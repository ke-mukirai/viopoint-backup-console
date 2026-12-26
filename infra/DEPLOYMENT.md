
# AWS deployment guide

This is a deployment checklist, not confirmation that AWS resources exist. Review costs before creating resources. Use `eu-north-1` unless there is a specific reason to choose another region. The Supabase database is in `eu-west-1`, so connections cross regions.

## 1. Configure database credentials in Parameter Store

Use AWS Systems Manager Parameter Store with Standard SecureString parameters.

Create two parameters in `eu-north-1`:

| Parameter name | Value |
|---|---|
| `/viopoint/backup/database_url` | Supabase database connection for CodeBuild |
| `/viopoint/backup/api_database_url` | Restricted API database connection for Lambda |

Use the AWS-managed encryption key `alias/aws/ssm`. Do not create a customer-managed KMS key for these parameters.

- `database_url` is used by CodeBuild to run database exports and read school records.
- `api_database_url` is used by Lambda to list schools and verify platform-admin membership.

Use the Supabase session pooler if the build environment cannot reach the direct database host.

Never put either database URL in GitHub, frontend files, logs or this chat. Do not expose them in screenshots.

### Create the restricted API role

Generate a long random password, then run this SQL manually in the Supabase SQL Editor after reviewing it. This is a production database change:

```sql
CREATE ROLE backup_api_reader
  LOGIN PASSWORD 'REPLACE_WITH_A_LONG_RANDOM_PASSWORD'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS
  CONNECTION LIMIT 5;

GRANT CONNECT ON DATABASE postgres TO backup_api_reader;
GRANT USAGE ON SCHEMA public TO backup_api_reader;
GRANT SELECT ON TABLE public.platform_admins, public.schools TO backup_api_reader;
```

`BYPASSRLS` is needed because these tables currently have RLS enabled. The role receives SELECT only on these two tables. Do not grant access to all tables or future default privileges.

Use the session-pooler host and the username format Supabase specifies for custom database roles when creating `api_database_url`.

## 2. Create the KMS key and private S3 bucket

Create a dedicated customer-managed KMS key in `eu-north-1`, then create a unique S3 bucket with:

- Block Public Access: all four settings enabled.
- Object ownership: bucket owner enforced; ACLs disabled.
- Versioning: enabled.
- Default encryption: SSE-KMS using the dedicated key.
- Bucket policy: deny requests where `aws:SecureTransport` is false.
- No lifecycle expiration rule; backups are retained until an administrator manually deletes them.

The worker explicitly requests SSE-KMS and downloads the uploaded object to verify SHA-256 before publishing its manifest.

Keep KMS key administration separate from application roles.

## 3. Configure the CodeBuild worker project

Create a CodeBuild project named `viopoint-backup-worker`.

- Source: this GitHub repository.
- Buildspec path: `worker/buildspec.yml`.
- Image: managed Ubuntu standard image 7.0 or newer.
- Runtime versions: Node.js 22 and Python 3.11.
- Privileged mode: enabled.
- Environment variables:
  - `BACKUP_BUCKET`
  - `BACKUP_PREFIX=viopoint`
  - `BACKUP_KMS_KEY_ARN`
  - `AWS_REGION=eu-north-1`

The buildspec retrieves `DATABASE_URL` from `/viopoint/backup/database_url` through Parameter Store.

The CodeBuild service role needs:

- `ssm:GetParameters` on `/viopoint/backup/database_url`.
- `kms:Decrypt` for the AWS-managed SSM key if required by the parameter's encryption permissions.
- `kms:Encrypt`, `kms:GenerateDataKey` and `kms:Decrypt` on the dedicated backup key.
- `s3:PutObject` and `s3:GetObject` on `arn:aws:s3:::BUCKET/viopoint/backups/*`.
- `s3:ListBucket` restricted to the `viopoint/backups/*` prefix.
- CloudWatch Logs permissions for its own log group.

Do not grant the worker `s3:DeleteObject`.

## 4. Deploy the Lambda API

Build the Lambda deployment package from `backend/`:

```bash
cd backend
npm install --omit=dev
zip -r ../viopoint-backup-api.zip .
```

Create a Node.js 22 Lambda function with handler `src/handler.handler`, 512 MB memory and a 30-second timeout.

Configure these environment variables:

- `AWS_REGION`
- `BACKUP_BUCKET`
- `BACKUP_PREFIX`
- `BACKUP_KMS_KEY_ARN`
- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY`
- `API_DATABASE_URL_PARAMETER=/viopoint/backup/api_database_url`
- `CODEBUILD_PROJECT_NAME`
- `ALLOWED_ORIGIN`

Lambda's role needs:

- `ssm:GetParameter` on `/viopoint/backup/api_database_url`.
- `kms:Decrypt` for the AWS-managed SSM key if required by the parameter's encryption permissions.
- `kms:Decrypt`, `kms:GenerateDataKey` and `kms:Encrypt` as required for the dedicated S3 backup key.
- `s3:ListBucket` restricted to `viopoint/backups/*` and `viopoint/jobs/*`.
- `s3:GetObject` on both prefixes.
- `s3:PutObject` only on `arn:aws:s3:::BUCKET/viopoint/jobs/*`.
- `s3:ListBucketVersions` and `s3:DeleteObjectVersion` on the backup prefix only if manual deletion is enabled.
- `codebuild:StartBuild` and `codebuild:BatchGetBuilds` on the one CodeBuild project.
- CloudWatch Logs permissions.

The API database connection is read-only. Do not add database write grants to the API role.

## 5. Create API Gateway HTTP API

Create an HTTP API with Lambda proxy integration and a `$default` route.

Configure CORS for the actual frontend origin, headers `authorization,content-type`, and methods `GET,POST,DELETE,OPTIONS`.

Do not enable unauthenticated access to protected routes. Lambda validates the Supabase Auth access token and checks `public.platform_admins` on every request.

Copy the API HTTPS invoke URL into `public/config.js` as `API_BASE_URL`.

## 6. Host the frontend separately

Use a separate Amplify app for this console. Do not replace the existing VioPoint portal app.

Publish the contents of `public/` and attach `backup.viopoint.co.ke` to the new app. Set `API_BASE_URL` in `public/config.js` to the API Gateway HTTPS URL before publishing.

The Supabase publishable key in `config.js` is intended for browser use. Never put database passwords, service-role keys or AWS credentials there.

## 7. Schedule full backups every three days

Create an EventBridge Scheduler schedule with expression `rate(3 days)` and flexible time window off.

Use an AWS SDK universal target for `codebuild:StartBuild` with:

```json
{
  "projectName": "viopoint-backup-worker",
  "environmentVariablesOverride": [
    { "name": "BACKUP_SCOPE", "value": "all", "type": "PLAINTEXT" }
  ]
}
```

The worker generates a backup UUID when `BACKUP_ID` is not supplied.

The scheduler role needs only `codebuild:StartBuild` on the worker project and required execution logging permissions.

Do not enable the schedule until testing is complete.

## 8. Test before production use

1. Deploy the API and worker, but do not enable the schedule.
2. Confirm a platform administrator can sign in and a non-admin receives HTTP 401/403.
3. Run a full public-schema backup and verify the S3 archive, encryption and SHA-256 round trip.
4. Run a school backup for a test school and inspect the JSONL table counts. Confirm every row has the requested `school_id`.
5. Restore both backup types into a disposable staging database. Confirm foreign-key order, triggers, policies, financial records, profile handling, school audit tables and global records.
6. Enable the three-day schedule only after successful staging tests.

Restore execution in the API remains locked until a separate restore implementation is reviewed and tested.

## Restore safety

This package intentionally returns HTTP 423 for `/restore/execute`.

Do not remove that lock or test destructive restore commands against the live VioPoint database.

A school restore must preserve other schools, the school row, Auth accounts, platform admins, global platform data and shared profiles. It must also create a pre-restore snapshot and financial reconciliation report.

External payment transactions are never reversed by a database restore.
