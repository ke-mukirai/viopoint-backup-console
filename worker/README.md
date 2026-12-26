# VioPoint backup worker

The worker runs in a Docker-enabled AWS CodeBuild project. It exports the `public` PostgreSQL schema from the VioPoint Supabase project, creates a compressed archive, calculates SHA-256, uploads the archive, downloads it again to verify the checksum, then publishes the manifest to a private S3 bucket using SSE-KMS.

## Supported export modes

- `BACKUP_SCOPE=all`: Supabase CLI v3 exports the public schema, public data and custom database roles.
- `BACKUP_SCOPE=school`: exports the public schema plus JSONL rows from each public base table that has a `school_id` column, filtered to the requested UUID. It also includes a school identity snapshot and per-table row counts.

The worker intentionally does not export Supabase-managed `auth` or `storage` schemas. It does not export Storage file contents. The school export is a portable data package, not a ready-to-run restore script.

## Required CodeBuild environment

`BACKUP_BUCKET`, `BACKUP_PREFIX`, `BACKUP_KMS_KEY_ARN`, `BACKUP_SCOPE`, `SCHOOL_ID` (school mode), `REQUESTED_BY`, and `AWS_REGION`. `BACKUP_ID` is optional; the worker generates a UUID when a scheduled job does not supply one.

The buildspec injects the worker-only `DATABASE_URL` from Secrets Manager secret `viopoint/backup/supabase`, JSON key `database_url`. Use the Supabase session-pooler connection string if the CodeBuild network cannot reach the direct database host. Never echo the URL.

## Required permissions

The CodeBuild role needs `secretsmanager:GetSecretValue` for that one secret, `kms:Encrypt` and `kms:GenerateDataKey` for the dedicated key, and `s3:PutObject` for the backup prefix. It should not have S3 delete permissions. The project must have privileged mode enabled because Supabase CLI `db dump` uses a container.

## Restore

Restore execution is disabled in the API. Before enabling it, build and test a school restore against a disposable staging database, including FK order, triggers, financial reconciliation, shared profiles, school audit logs, session expiry, and verification that other schools are unchanged.
