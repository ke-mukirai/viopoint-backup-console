# VioPoint Backup Console

A separate private backup-management website for `backup.viopoint.co.ke`. It is designed to run beside the existing VioPoint school portal; it does not replace or modify the portal.

## What is implemented in this package

- Admin sign-in using the existing Supabase Auth account.
- API-side verification that the signed-in user exists in `public.platform_admins`.
- Read-only school listing through a dedicated API database role.
- Manual full-project and individual-school backup job requests through AWS CodeBuild.
- Full `public` schema/data export and individual-school JSONL exports.
- SHA-256 calculation and S3 read-back verification before the backup manifest is published.
- Private S3 upload using AWS KMS server-side encryption.
- Backup history and summary endpoints backed by S3 manifests.
- Restore preview metadata; restore execution is deliberately disabled.
- Manual backup deletion requires an exact typed confirmation.
- Worker can be invoked every three days by EventBridge Scheduler.

## Important scope boundary

The phrase “full project backup” in this implementation means the complete **VioPoint `public` PostgreSQL schema**: its schema, data and custom database roles. Supabase CLI intentionally excludes managed `auth`, `storage` and extension-managed schemas. Therefore this package does not back up Auth users/sessions or Storage file contents. Storage objects are excluded as requested. See the current Supabase backup guidance: [Database backups](https://supabase.com/docs/guides/platform/backups) and [Backup and restore using the CLI](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore).

A school backup contains the public schema plus records from public base tables with a `school_id` column, filtered to the selected school UUID. The database audit confirmed that the VioPoint project currently has 47 such public base tables and all their `school_id` columns are UUIDs. Global platform tables are not included in an individual-school data export. The school row itself is included only as an identity snapshot, not as an instruction to overwrite it.

Backups are marked `stored` after the archive is uploaded to S3 and downloaded again for SHA-256 comparison. They are **not** marked restore-verified. A successful restore test against an isolated staging database is a separate check and has not yet been run.

## Architecture

Browser -> API Gateway -> Lambda API -> Supabase Auth + read-only Postgres role
                                      -> CodeBuild worker -> private SSE-KMS S3
EventBridge Scheduler -> CodeBuild worker (every 3 days)

The API Lambda uses a read-only database login. The CodeBuild worker uses a separate database connection held in Secrets Manager. Do not put either connection string, a Supabase service-role key, AWS credentials, or a KMS key in browser files.

## Files

- `public/`: static website, Supabase Auth login, API client and dashboard.
- `backend/`: Node.js 22 Lambda API.
- `worker/`: Python export worker and CodeBuild buildspec.
- `infra/DEPLOYMENT.md`: AWS setup, permissions and deployment sequence.

## Local checks

From the project root:

```bash
node --check backend/src/handler.js
node --check public/app.js
python3 -m py_compile worker/backup_worker.py
```

To preview the UI locally, serve the `public/` directory with a local static server. Set `API_BASE_URL` in `public/config.js` only after the API Gateway HTTPS endpoint exists.

## API routes

All routes except `GET /health` require a valid Supabase Auth access token **and** a matching row in `public.platform_admins`.

- `GET /health`
- `GET /summary`
- `GET /schools`
- `GET /backups?scope=all|school&schoolId=...&limit=...`
- `POST /backups` with `{ "scope":"all" }` or `{ "scope":"school", "schoolId":"UUID" }`
- `POST /restore/preview` with `{ "backupId":"UUID" }`
- `POST /restore/execute` — returns HTTP 423; intentionally disabled
- `DELETE /backups/{backupId}` with `{ "confirmation":"DELETE BACKUP UUID" }`

## Current deployment state

The backend code is implemented in this package, but it is **not deployed**. No AWS resources have been created, no production backup has been run, and no production records have been changed. AWS setup and the first controlled test are still required.
