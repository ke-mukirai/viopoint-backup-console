
import { randomUUID } from 'node:crypto';

import {
  CodeBuildClient,
  StartBuildCommand,
  BatchGetBuildsCommand
} from '@aws-sdk/client-codebuild';

import {
  S3Client,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectsCommand
} from '@aws-sdk/client-s3';

import {
  SSMClient,
  GetParameterCommand
} from '@aws-sdk/client-ssm';

import pg from 'pg';

const { Pool } = pg;

const region = process.env.AWS_REGION || 'eu-north-1';
const s3 = new S3Client({ region });
const codebuild = new CodeBuildClient({ region });
const ssm = new SSMClient({ region });

const allowedOrigin =
  process.env.ALLOWED_ORIGIN || 'https://backup.viopoint.co.ke';

const prefix = (process.env.BACKUP_PREFIX || 'viopoint')
  .replace(/^\/+|\/+$/g, '');

let cachedDbUrl;
let pool;

const response = (statusCode, body, origin = allowedOrigin) => ({
  statusCode,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store, max-age=0',
    'access-control-allow-origin': origin,
    'access-control-allow-headers': 'authorization,content-type',
    'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
    'vary': 'Origin'
  },
  body: statusCode === 204 ? '' : JSON.stringify(body)
});

const fail = (statusCode, message, origin) =>
  response(statusCode, { message }, origin);

const parseBody = (event) => {
  if (!event.body) return {};

  try {
    return JSON.parse(
      event.isBase64Encoded
        ? Buffer.from(event.body, 'base64').toString()
        : event.body
    );
  } catch {
    throw new Error('Request body must be valid JSON.');
  }
};

const uuid = (value) =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

const streamToString = async (stream) => {
  const chunks = [];

  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }

  return Buffer.concat(chunks).toString('utf8');
};

// Read the restricted API database URL from SSM Parameter Store.
async function getDatabaseUrl() {
  if (cachedDbUrl) return cachedDbUrl;

  const parameterName = process.env.API_DATABASE_URL_PARAMETER;

  if (!parameterName) {
    throw new Error('API_DATABASE_URL_PARAMETER is not configured.');
  }

  const result = await ssm.send(
    new GetParameterCommand({
      Name: parameterName,
      WithDecryption: true
    })
  );

  const databaseUrl = result.Parameter?.Value;

  if (!databaseUrl) {
    throw new Error('The API database URL parameter is empty.');
  }

  cachedDbUrl = databaseUrl;

  return cachedDbUrl;
}

async function getPool() {
  if (!pool) {
    pool = new Pool({
      connectionString: await getDatabaseUrl(),
      max: 2,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 8000,
      ssl: { rejectUnauthorized: true }
    });
  }

  return pool;
}

// Verify the Supabase access token and platform administrator status.
async function authenticate(event) {
  const header =
    event.headers?.authorization ||
    event.headers?.Authorization ||
    '';

  const token = header.match(/^Bearer\s+(.+)$/i)?.[1];

  if (!token) return null;

  const supabaseUrl = process.env.SUPABASE_URL;
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;

  if (!supabaseUrl || !publishableKey) {
    throw new Error('Supabase Auth settings are not configured.');
  }

  const authResponse = await fetch(
    `${supabaseUrl.replace(/\/$/, '')}/auth/v1/user`,
    {
      headers: {
        apikey: publishableKey,
        authorization: `Bearer ${token}`
      },
      signal: AbortSignal.timeout(10000)
    }
  );

  if (!authResponse.ok) return null;

  const user = await authResponse.json();

  if (!user?.id || !uuid(user.id)) return null;

  const db = await getPool();

  const admin = await db.query(
    'SELECT 1 FROM public.platform_admins WHERE user_id = $1 LIMIT 1',
    [user.id]
  );

  return {
    id: user.id,
    email: user.email || '',
    isPlatformAdmin: admin.rowCount > 0
  };
}

// Read backup manifests and job records from S3.
async function listManifests() {
  const bucket = process.env.BACKUP_BUCKET;

  if (!bucket) {
    throw new Error('BACKUP_BUCKET is not configured.');
  }

  const items = [];
  const completedIds = new Set();

  let token;

  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: `${prefix}/backups/`,
        ContinuationToken: token
      })
    );

    for (const obj of page.Contents || []) {
      if (!obj.Key?.endsWith('/manifest.json')) continue;

      try {
        const file = await s3.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: obj.Key
          })
        );

        const manifest = JSON.parse(
          await streamToString(file.Body)
        );

        completedIds.add(manifest.backupId);

        items.push({
          ...manifest,
          id: manifest.backupId,
          name:
            manifest.scope === 'all'
              ? 'Full project database'
              : `School ${String(manifest.schoolId || '').slice(0, 8)}`,
          manifestKey: obj.Key
        });
      } catch (error) {
        console.error(
          'Skipping unreadable backup manifest',
          obj.Key,
          error?.name || 'error'
        );
      }
    }

    token = page.IsTruncated
      ? page.NextContinuationToken
      : undefined;

  } while (token);

  // Include running and failed CodeBuild jobs in backup history.
  const jobs = [];

  token = undefined;

  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: `${prefix}/jobs/`,
        ContinuationToken: token
      })
    );

    for (const obj of page.Contents || []) {
      if (!obj.Key?.endsWith('.json')) continue;

      try {
        const file = await s3.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: obj.Key
          })
        );

        const job = JSON.parse(
          await streamToString(file.Body)
        );

        if (!completedIds.has(job.backupId)) {
          jobs.push(job);
        }
      } catch (error) {
        console.error(
          'Skipping unreadable backup job',
          obj.Key,
          error?.name || 'error'
        );
      }
    }

    token = page.IsTruncated
      ? page.NextContinuationToken
      : undefined;

  } while (token);

  const buildIds = jobs
    .map(job => job.buildId)
    .filter(Boolean);

  const buildMap = new Map();

  for (let i = 0; i < buildIds.length; i += 100) {
    const batch = await codebuild.send(
      new BatchGetBuildsCommand({
        ids: buildIds.slice(i, i + 100)
      })
    );

    for (const build of batch.builds || []) {
      buildMap.set(build.id, build.buildStatus);
    }
  }

  for (const job of jobs) {
    const buildStatus = job.buildId
      ? buildMap.get(job.buildId)
      : null;

    const statusMap = {
      QUEUED: 'queued',
      IN_PROGRESS: 'running',
      SUCCEEDED: 'completed_unverified',
      FAILED: 'failed',
      FAULT: 'failed',
      STOPPED: 'stopped',
      TIMED_OUT: 'failed'
    };

    const status =
      statusMap[buildStatus] ||
      (
        job.status === 'failed_to_start'
          ? 'failed'
          : job.status === 'starting'
            ? 'starting'
            : 'unknown'
      );

    items.push({
      ...job,
      id: job.backupId,
      name:
        job.scope === 'all'
          ? 'Full project database'
          : `School ${String(job.schoolId || '').slice(0, 8)}`,
      status
    });
  }

  return items.sort((a, b) =>
    String(b.createdAt || '').localeCompare(
      String(a.createdAt || '')
    )
  );
}

async function getManifest(backupId) {
  if (!uuid(backupId)) return null;

  const key = `${prefix}/backups/${backupId}/manifest.json`;

  try {
    const file = await s3.send(
      new GetObjectCommand({
        Bucket: process.env.BACKUP_BUCKET,
        Key: key
      })
    );

    return {
      ...JSON.parse(await streamToString(file.Body)),
      manifestKey: key
    };
  } catch (error) {
    if (
      error?.name === 'NoSuchKey' ||
      error?.$metadata?.httpStatusCode === 404
    ) {
      return null;
    }

    throw error;
  }
}

// Start a full-project or individual-school backup.
async function startBackup(body, actor) {
  const scope = body.scope;

  if (!['all', 'school'].includes(scope)) {
    throw Object.assign(
      new Error('scope must be all or school.'),
      { statusCode: 400 }
    );
  }

  if (scope === 'school' && !uuid(body.schoolId)) {
    throw Object.assign(
      new Error('A valid schoolId is required.'),
      { statusCode: 400 }
    );
  }

  if (scope === 'school') {
    const db = await getPool();

    const found = await db.query(
      'SELECT id FROM public.schools WHERE id = $1 LIMIT 1',
      [body.schoolId]
    );

    if (!found.rowCount) {
      throw Object.assign(
        new Error('School not found.'),
        { statusCode: 404 }
      );
    }
  }

  const buildProject = process.env.CODEBUILD_PROJECT_NAME;

  if (!buildProject) {
    throw new Error('CODEBUILD_PROJECT_NAME is not configured.');
  }

  const backupId = randomUUID();
  const jobKey = `${prefix}/jobs/${backupId}.json`;

  const job = {
    backupId,
    scope,
    schoolId: scope === 'school' ? body.schoolId : null,
    requestedBy: actor.id,
    createdAt: new Date().toISOString(),
    status: 'starting',
    buildId: null
  };

  await s3.send(
    new PutObjectCommand({
      Bucket: process.env.BACKUP_BUCKET,
      Key: jobKey,
      Body: JSON.stringify(job),
      ContentType: 'application/json'
    })
  );

  try {
    const started = await codebuild.send(
      new StartBuildCommand({
        projectName: buildProject,
        environmentVariablesOverride: [
          {
            name: 'BACKUP_SCOPE',
            value: scope,
            type: 'PLAINTEXT'
          },
          {
            name: 'SCHOOL_ID',
            value: scope === 'school' ? body.schoolId : '',
            type: 'PLAINTEXT'
          },
          {
            name: 'BACKUP_ID',
            value: backupId,
            type: 'PLAINTEXT'
          },
          {
            name: 'REQUESTED_BY',
            value: actor.id,
            type: 'PLAINTEXT'
          }
        ]
      })
    );

    job.buildId = started.build?.id || null;
    job.status = 'queued';

    await s3.send(
      new PutObjectCommand({
        Bucket: process.env.BACKUP_BUCKET,
        Key: jobKey,
        Body: JSON.stringify(job),
        ContentType: 'application/json'
      })
    );

    return {
      backupId,
      buildId: job.buildId,
      status: 'queued',
      scope
    };

  } catch (error) {
    job.status = 'failed_to_start';

    await s3.send(
      new PutObjectCommand({
        Bucket: process.env.BACKUP_BUCKET,
        Key: jobKey,
        Body: JSON.stringify(job),
        ContentType: 'application/json'
      })
    );

    throw error;
  }
}

export const handler = async (event) => {
  const origin =
    event.headers?.origin ||
    event.headers?.Origin ||
    allowedOrigin;

  if (origin !== allowedOrigin) {
    return fail(403, 'Origin not allowed.', allowedOrigin);
  }

  const method =
    event.requestContext?.http?.method ||
    event.httpMethod ||
    'GET';

  const path =
    event.rawPath ||
    event.path ||
    '/';

  if (method === 'OPTIONS') {
    return response(204, {}, allowedOrigin);
  }

  if (method === 'GET' && path === '/health') {
    return response(200, {
      ok: true,
      service: 'viopoint-backup-api',
      mode: 'backend-enabled'
    });
  }

  try {
    const actor = await authenticate(event);

    if (!actor) {
      return fail(
        401,
        'Sign in with your VioPoint account.',
        allowedOrigin
      );
    }

    if (!actor.isPlatformAdmin) {
      return fail(
        403,
        'This account is not registered as a VioPoint platform administrator.',
        allowedOrigin
      );
    }

    const query = event.queryStringParameters || {};

    if (method === 'GET' && path === '/schools') {
      const [db, manifests] = await Promise.all([
        getPool(),
        listManifests()
      ]);

      const result = await db.query(
        'SELECT id, name, status FROM public.schools ORDER BY name'
      );

      const latestBySchool = new Map();

      for (const item of manifests) {
        if (
          item.scope === 'school' &&
          item.status === 'stored' &&
          item.schoolId &&
          !latestBySchool.has(item.schoolId)
        ) {
          latestBySchool.set(item.schoolId, item.createdAt);
        }
      }

      return response(200, {
        items: result.rows.map(row => ({
          id: row.id,
          name: row.name,
          status: row.status,
          lastBackup: latestBySchool.get(row.id) || null
        }))
      });
    }

    if (method === 'GET' && path === '/backups') {
      let items = await listManifests();

      if (query.scope) {
        items = items.filter(x => x.scope === query.scope);
      }

      if (query.schoolId) {
        items = items.filter(
          x => x.schoolId === query.schoolId
        );
      }

      const limit = Math.min(
        Math.max(Number(query.limit) || 100, 1),
        500
      );

      return response(200, {
        items: items.slice(0, limit)
      });
    }

    if (method === 'GET' && path === '/summary') {
      const [items, db] = await Promise.all([
        listManifests(),
        getPool()
      ]);

      const schools = await db.query(
        'SELECT count(*)::int AS count FROM public.schools'
      );

      const stored = items.filter(
        item => item.status === 'stored'
      );

      const bytes = stored.reduce(
        (sum, item) => sum + (Number(item.bytes) || 0),
        0
      );

      const activeJobs = items.filter(
        item => ['starting', 'queued', 'running'].includes(item.status)
      ).length;

      const failedJobs = items.filter(
        item => ['failed', 'stopped', 'unknown'].includes(item.status)
      ).length;

      const latest = stored[0];

      return response(200, {
        totalBackups: stored.length,
        activeJobs,
        failedJobs,
        lastBackupStored: latest?.createdAt || null,
        schoolCount: schools.rows[0]?.count ?? 0,
        storageUsed: `${(bytes / (1024 ** 3)).toFixed(3)} GB`,
        storageBytes: bytes
      });
    }

    if (method === 'POST' && path === '/backups') {
      const result = await startBackup(
        parseBody(event),
        actor
      );

      return response(202, result);
    }

    if (method === 'POST' && path === '/restore/preview') {
      const body = parseBody(event);
      const manifest = await getManifest(body.backupId);

      if (!manifest) {
        return fail(404, 'Backup not found.', allowedOrigin);
      }

      if (
        body.schoolId &&
        manifest.scope === 'school' &&
        body.schoolId !== manifest.schoolId
      ) {
        return fail(
          400,
          'The selected school does not match this backup.',
          allowedOrigin
        );
      }

      return response(200, {
        backupId: manifest.backupId,
        scope: manifest.scope,
        schoolId: manifest.schoolId || null,
        createdAt: manifest.createdAt,
        bytes: manifest.bytes,
        tableCounts: manifest.tableCounts || {},
        limitations: manifest.limitations || [],
        checksumVerified: manifest.checksumVerified === true,
        restoreVerified: manifest.restoreVerified === true,
        executionEnabled: false,
        summary:
          'Backup integrity metadata is available. Restore execution remains locked until the recovery process has passed isolated staging tests.'
      });
    }

    // Restore execution is intentionally disabled.
    if (method === 'POST' && path === '/restore/execute') {
      return fail(
        423,
        'Restore execution is disabled until isolated staging restore tests and reconciliation checks are approved.',
        allowedOrigin
      );
    }

    const deleteMatch = path.match(
      /^\/backups\/([0-9a-f-]{36})$/i
    );

    if (method === 'DELETE' && deleteMatch) {
      const backupId = deleteMatch[1];
      const body = parseBody(event);

      if (body.confirmation !== `DELETE BACKUP ${backupId}`) {
        return fail(
          400,
          `Type DELETE BACKUP ${backupId} to confirm manual deletion.`,
          allowedOrigin
        );
      }

      const manifest = await getManifest(backupId);

      if (!manifest) {
        return fail(404, 'Backup not found.', allowedOrigin);
      }

      const bucket = process.env.BACKUP_BUCKET;
      const objectPrefix = `${prefix}/backups/${backupId}/`;

      let keyMarker;
      let versionMarker;
      let deletedVersions = 0;

      do {
        const listed = await s3.send(
          new ListObjectVersionsCommand({
            Bucket: bucket,
            Prefix: objectPrefix,
            KeyMarker: keyMarker,
            VersionIdMarker: versionMarker
          })
        );

        const objects = [
          ...(listed.Versions || []).map(x => ({
            Key: x.Key,
            VersionId: x.VersionId
          })),
          ...(listed.DeleteMarkers || []).map(x => ({
            Key: x.Key,
            VersionId: x.VersionId
          }))
        ];

        for (let i = 0; i < objects.length; i += 1000) {
          const batch = objects.slice(i, i + 1000);

          if (batch.length) {
            const deletion = await s3.send(
              new DeleteObjectsCommand({
                Bucket: bucket,
                Delete: {
                  Objects: batch,
                  Quiet: true
                }
              })
            );

            if (deletion.Errors?.length) {
              throw new Error(
                'S3 reported one or more object-version deletion failures.'
              );
            }
          }

          deletedVersions += batch.length;
        }

        keyMarker = listed.IsTruncated
          ? listed.NextKeyMarker
          : undefined;

        versionMarker = listed.IsTruncated
          ? listed.NextVersionIdMarker
          : undefined;

      } while (keyMarker);

      return response(200, {
        deleted: true,
        backupId,
        deletedVersions
      });
    }

    return fail(404, 'Not found.', allowedOrigin);

  } catch (error) {
    console.error(
      'Backup API request failed',
      error?.name || 'Error',
      error?.statusCode || 500
    );

    return fail(
      error.statusCode || 500,
      error.statusCode
        ? error.message
        : 'The backup API could not complete this request.',
      allowedOrigin
    );
  }
};
