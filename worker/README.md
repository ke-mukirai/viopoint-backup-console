
# VioPoint Backup Worker

The worker runs in a Docker-enabled AWS CodeBuild project. It exports database data from the VioPoint Supabase project, creates a compressed archive, calculates SHA-256, uploads the archive to a private S3 bucket using SSE-KMS, downloads it again to verify the checksum, and publishes a manifest.

## Supported export modes

### Full backup

`BACKUP_SCOPE=all`

Exports the PostgreSQL public schema, public data and custom database roles.

Supabase-managed `auth` and `storage` schemas are excluded. Supabase Storage file contents are not included.

### Individual-school backup

`BACKUP_SCOPE=school`

Exports the public schema and JSONL rows from public base tables containing a `school_id` column, filtered to the requested school UUID.

It also includes a school identity snapshot and per-table row counts.

Important: This is not guaranteed to contain every related record belonging to a school. Tables without a `school_id` column may contain related records that are not included. It is a portable data package, not a ready-to-run restore script.

## Required CodeBuild environment

- `BACKUP_BUCKET`
- `BACKUP_PREFIX`
- `BACKUP_KMS_KEY_ARN`
- `BACKUP_SCOPE`
- `SCHOOL_ID` (school backups only)
- `REQUESTED_BY`
- `AWS_REGION`
- `BACKUP_ID` (optional)

The buildspec retrieves the worker database URL from AWS Systems Manager Parameter Store:

`/viopoint/backup/database_url`

The parameter must be stored as a SecureString. Never print or expose the database URL.

## Required permissions

The CodeBuild service role needs:

- `ssm:GetParameters` for the worker database URL parameter.
- Required KMS decrypt permission to retrieve the SecureString, if applicable.
- `s3:PutObject` to upload backup archives and manifests.
- `s3:GetObject` to download archives for checksum verification.
- Required KMS permissions for SSE-KMS encryption and decryption.
- CloudWatch Logs permissions for build logs.

Do not grant the worker S3 deletion permissions.

Enable privileged mode because Supabase CLI database dumps use Docker.

## Restore

Restore execution remains disabled in the API.

Before enabling restore, test against a disposable staging database. Validate foreign-key order, triggers, financial reconciliation, shared profiles, school audit logs, session expiry, and that other schools remain unchanged.
