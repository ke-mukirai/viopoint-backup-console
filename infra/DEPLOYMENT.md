# AWS deployment guide

This is a deployment checklist, not a statement that AWS resources already exist. Create resources in the AWS account only after reviewing the expected charges. Use `eu-north-1` for the VioPoint backup services unless there is a specific reason to choose another region. The Supabase database is in `eu-west-1`, so the database connection will cross regions.

## 1. Create a dedicated Secrets Manager secret

Create a JSON secret named `viopoint/backup/supabase` with two values:

```json
{
  "database_url": "postgresql://...",
  "api_database_url": "postgresql://..."
}
```

- `database_url`: the Supabase database connection used only by CodeBuild to run `supabase db dump` and read school rows. Use the connection details from the Supabase dashboard. Use the session pooler if the build environment cannot reach the direct host.
- `api_database_url`: a separate restricted read-only database login used only by Lambda to list schools and verify platform-admin membership.

Never paste either URL into the frontend, GitHub, source files, CodeBuild logs or this chat.

### Create the restricted API role

Generate a long random password, then run this SQL manually in the Supabase SQL Editor after reviewing it. This is a production DDL change, so it is intentionally not run by this package:

```sql
CREATE ROLE backup_api_reader
  LOGIN PASSWORD 'REPLACE_WITH_A_LONG_RANDOM_PASSWORD'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS
  CONNECTION LIMIT 5;

GRANT CONNECT ON DATABASE postgres TO backup_api_reader;
GRANT USAGE ON SCHEMA public TO backup_api_reader;
GRANT SELECT ON TABLE public.platform_admins, public.schools TO backup_api_reader;
```

`BYPASSRLS` is needed because both `platform_admins` and `schools` currently have RLS enabled. The role receives SELECT only on those two tables; it receives no write privileges and no membership in other roles. Do not grant it access to all tables or future default privileges. Use the session-pooler host and the username format shown by Supabase for custom database roles when building `api_database_url`.

## 2. Create the KMS key and private S3 bucket

Create a dedicated customer-managed KMS key in `eu-north-1`, then a unique S3 bucket with:

- Block Public Access: all four settings enabled.
- Object ownership: bucket owner enforced; ACLs disabled.
- Versioning: enabled.
- Default server-side encryption: SSE-KMS using the dedicated key.
- Bucket policy: deny requests where `aws:SecureTransport` is false.
- No lifecycle expiration rule; backups are retained until an administrator manually deletes them.

The worker also explicitly requests SSE-KMS and downloads the uploaded object to verify SHA-256 before publishing its manifest. Keep KMS key administration separate from application roles.

## 3. Configure the CodeBuild worker project

Create a CodeBuild project named `viopoint-backup-worker`:

- Source: the repository containing this project.
- Buildspec path: `worker/buildspec.yml`.
- Image: managed Ubuntu standard image 7.0 or newer, Linux, standard runtime.
- Runtime versions: Node.js 22 and Python 3.11 (declared in buildspec).
- Privileged mode: enabled, because Supabase CLI database dump runs its Postgres tooling in a container.
- Environment variables: `BACKUP_BUCKET`, `BACKUP_PREFIX=viopoint`, `BACKUP_KMS_KEY_ARN`, `AWS_REGION=eu-north-1`.
- Secrets Manager mapping in buildspec injects `DATABASE_URL` from `viopoint/backup/supabase:database_url`.

The CodeBuild service role should have only:

- `secretsmanager:GetSecretValue` on the one Supabase backup secret.
- `kms:Encrypt`, `kms:GenerateDataKey`, and `kms:Decrypt` on the dedicated backup key (Decrypt is needed for the S3 read-back verification).
- `s3:PutObject` and `s3:GetObject` on `arn:aws:s3:::BUCKET/viopoint/backups/*`.
- `s3:ListBucket` on the bucket, restricted to the `viopoint/backups/*` prefix.
- CloudWatch Logs permissions for its own log group.

Do **not** grant the worker `s3:DeleteObject`.

## 4. Deploy the Lambda API

Build the Lambda deployment package from `backend/`:

```bash
cd backend
npm install --omit=dev
zip -r ../viopoint-backup-api.zip .
```

Create a Node.js 22 Lambda function with handler `src/handler.handler`, 512 MB memory and a 30-second timeout. Configure these environment variables from `.env.example`:

- `AWS_REGION`
- `BACKUP_BUCKET`
- `BACKUP_PREFIX`
- `BACKUP_KMS_KEY_ARN`
- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY`
- `SUPABASE_DB_SECRET_ARN`
- `CODEBUILD_PROJECT_NAME`
- `ALLOWED_ORIGIN`

Lambda's role should have:

- `secretsmanager:GetSecretValue` on the same secret (the function reads only `api_database_url`).
- `kms:Decrypt` for reading encrypted S3 manifests, plus `kms:GenerateDataKey` (and `kms:Encrypt` where required by the key policy) for job records written under the bucket's default SSE-KMS encryption.
- `s3:ListBucket` restricted to `viopoint/backups/*` and `viopoint/jobs/*`; `s3:GetObject` on both prefixes; and `s3:PutObject` only on `arn:aws:s3:::BUCKET/viopoint/jobs/*` for API job-state records.
- `s3:ListBucketVersions` on the bucket and `s3:DeleteObjectVersion` on the backup prefix only if manual deletion is enabled; the API requires the exact typed confirmation phrase and purges all versions for that backup ID.
- `codebuild:StartBuild` and `codebuild:BatchGetBuilds` on the one CodeBuild project.
- CloudWatch Logs permissions.

The API's database connection is read-only. Do not add database write grants to the API role.

## 5. Create API Gateway HTTP API

Create an HTTP API with Lambda proxy integration to the API function and a `$default` route. Configure CORS for exactly `https://backup.viopoint.co.ke`, headers `authorization,content-type`, and methods `GET,POST,DELETE,OPTIONS`. Do not enable unauthenticated access to protected routes; the Lambda validates the Supabase Auth access token and then checks `public.platform_admins` on every request.

Copy the API's HTTPS invoke URL into `public/config.js` as `API_BASE_URL`.

## 6. Host the frontend separately

Create a new Amplify app for this console. Do not replace the existing VioPoint portal app. Publish the contents of `public/` and attach `backup.viopoint.co.ke` to the new app. Set `API_BASE_URL` in `public/config.js` to the API Gateway HTTPS URL before publishing.

The public Supabase publishable key in `config.js` is intended for browser use. Never place the database password, service-role key or AWS credentials there.

## 7. Schedule the full backup every three days

Create an EventBridge Scheduler schedule with expression `rate(3 days)` and flexible time window off. Use an AWS SDK universal target for `codebuild:StartBuild` with the worker project name and this input:

```json
{
  "projectName": "viopoint-backup-worker",
  "environmentVariablesOverride": [
    { "name": "BACKUP_SCOPE", "value": "all", "type": "PLAINTEXT" }
  ]
}
```

The worker generates a backup UUID when `BACKUP_ID` is not supplied. The scheduler role needs only `codebuild:StartBuild` on the worker project and the permissions required to write its own execution logs.

## 8. Test before production use

1. Deploy the API and worker but do not enable the schedule yet.
2. Sign in with a VioPoint platform-admin account and confirm a non-admin account receives HTTP 401/403.
3. Run a full public-schema backup and verify the S3 archive, manifest, SSE-KMS encryption and SHA-256 round trip.
4. Run a school backup for a test school and inspect the JSONL table counts and confirm every row has the requested `school_id`.
5. Restore both backup types into a disposable staging database. Confirm foreign-key order, triggers, policies, financial records, profile handling, school audit tables and global records.
6. Only after successful staging tests, enable the 3-day schedule. Restore execution in the API remains locked until a separate restore implementation is reviewed and tested.

## Restore safety

This package intentionally returns HTTP 423 for `/restore/execute`. Do not remove that lock or test destructive restore commands against the live VioPoint database. A school restore must preserve other schools, the school row, Auth accounts, platform admins, global platform data and shared profiles; it must also create a pre-restore snapshot and financial reconciliation report. External payment transactions are never reversed by a database restore.
