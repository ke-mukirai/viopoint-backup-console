
# VioPoint Backup Console — AWS Deployment Guide

This is a deployment plan, not confirmation that AWS resources exist.

**Deployment status: NOT READY FOR PRODUCTION.**

Do not create chargeable resources or connect the backup worker to production until the outstanding code, security and cost reviews are complete.

Use AWS region `eu-north-1` unless otherwise approved. The Supabase database is in `eu-west-1`, so database connections cross regions.

## 1. Architecture

The intended architecture is:

- Frontend: separate AWS Amplify application.
- API: AWS Lambda behind API Gateway HTTP API.
- Backup execution: Docker-enabled AWS CodeBuild.
- Database credentials: Systems Manager Parameter Store.
- Backup storage: private, versioned S3 bucket with SSE-KMS encryption.
- Scheduled backups: EventBridge Scheduler.
- Database: existing VioPoint Supabase project.

The backup console must remain separate from the existing VioPoint school portal.

## 2. Configure database credentials in Parameter Store

Use AWS Systems Manager Parameter Store with Standard SecureString parameters in `eu-north-1`.

Create two separate parameters:

| Parameter | Purpose |
|---|---|
| `/viopoint/backup/database_url` | Database connection for CodeBuild |
| `/viopoint/backup/api_database_url` | Restricted database connection for Lambda |

Use the AWS-managed encryption key `alias/aws/ssm`.

Do not create a customer-managed KMS key for these parameters.

The first parameter is used by the backup worker to export database information.

The second parameter is used by Lambda to read school information and verify platform-administrator membership.

Use the Supabase session pooler if the CodeBuild environment cannot reach the direct database host.

Never place database URLs in GitHub, frontend configuration, logs or screenshots.

### Restricted API database role

A restricted PostgreSQL role has been created for the API.

Its intended permissions are:

- Login to PostgreSQL.
- Read `public.platform_admins`.
- Read `public.schools`.
- No database writes.
- No access to unrelated tables.

The role uses `BYPASSRLS` because the two permitted tables have RLS enabled. Its table grants must remain limited to those two tables.

Do not grant access to all tables or future default privileges.

Use the session-pooler host and the correct custom-role username format when configuring the API connection parameter.

Do not recreate the role if it already exists.

## 3. Create the private backup S3 bucket

Create a unique S3 bucket in `eu-north-1`.

Required configuration:

- Block all public access.
- Bucket owner enforced object ownership.
- ACLs disabled.
- Versioning enabled.
- Default encryption using SSE-KMS.
- Dedicated customer-managed KMS key.
- Bucket policy denying insecure transport.
- No automatic expiration or lifecycle deletion.

Backups must remain stored until an authorized administrator manually deletes them.

The worker uploads an archive and manifest under:

`viopoint/backups/{backupId}/`

Job records are stored under:

`viopoint/jobs/`

### KMS security

Create a dedicated KMS key for backup objects.

Keep key administration separate from the application roles.

The worker and Lambda roles must receive only the cryptographic permissions they require.

The KMS key policy must also allow the relevant IAM roles to use the key. IAM permissions alone do not guarantee access if the key policy does not permit it.

Do not disable or schedule deletion of the key while encrypted backups still need to be recovered.

## 4. Configure the CodeBuild worker

Create a CodeBuild project named:

`viopoint-backup-worker`

Configuration:

| Setting | Value |
|---|---|
| Repository | `ke-mukirai/viopoint-backup-console` |
| Branch | `main` |
| Buildspec | `worker/buildspec.yml` |
| Region | `eu-north-1` |
| Node.js | 22 |
| Python | 3.11 |
| Privileged mode | Enabled |

The buildspec retrieves the worker database URL from:

`/viopoint/backup/database_url`

The worker requires these environment variables:

- `BACKUP_BUCKET`
- `BACKUP_PREFIX=viopoint`
- `BACKUP_KMS_KEY_ARN`
- `BACKUP_SCOPE`
- `SCHOOL_ID` for school backups
- `BACKUP_ID` (optional)
- `REQUESTED_BY`
- `AWS_REGION`

`DATABASE_URL` is injected securely through the buildspec. Never print it.

### CodeBuild IAM permissions

The CodeBuild service role needs:

- `ssm:GetParameters` on `/viopoint/backup/database_url`.
- Required KMS decrypt permission for the SSM SecureString.
- `s3:PutObject` on the backup prefix.
- `s3:GetObject` on the backup prefix for checksum verification.
- `s3:ListBucket` restricted to the required backup prefix, if needed by the worker.
- `kms:GenerateDataKey` for uploading encrypted objects.
- `kms:Decrypt` for downloading encrypted objects.
- CloudWatch Logs permissions for its build logs.

Do not grant `s3:DeleteObject` or `s3:DeleteObjectVersion` to the worker.

The worker must not have permission to delete existing backups.

## 5. School backup limitations — deployment blocker

The current school export:

- Exports rows from public tables containing a `school_id` column.
- Creates JSONL files.
- Includes a school identity snapshot.
- Records per-table row counts.

It does not automatically discover every related record in tables without a `school_id` column.

It may therefore omit related records belonging to the selected school.

**Do not advertise this feature as a complete school backup.**

Before enabling school backups for production use:

1. Inspect the public schema and foreign-key relationships.
2. Identify tables containing school-specific related records without a `school_id` column.
3. Define safe ownership and filtering rules for those records.
4. Check shared records and records linked to multiple schools.
5. Test the resulting export against a disposable staging database.
6. Verify that the exported data represents the selected school without including another school's private data.

Until these checks pass, school backup functionality must be considered experimental.

## 6. Deploy the Lambda API

The API is built from the `backend/` directory.

<<<<<<< HEAD
Build command:
=======
Build command (from the repository root, in AWS CloudShell or another Node.js 22+ environment):
>>>>>>> 51c82de (second push)

```bash
bash backend/build-lambda.sh
```

<<<<<<< HEAD
Create a Lambda function with:

=======
This installs production dependencies, runs the handler syntax check, and creates `viopoint-backup-api.zip` at the repository root. The ZIP contains `src/handler.js`, `package.json`, and `node_modules/` at its root. Upload that ZIP to Lambda. Do not upload the source-repository ZIP directly as the Lambda deployment package.

Create a Lambda function with:

>>>>>>> 51c82de (second push)
| Setting | Value |
|---|---|
| Runtime | Node.js 22 |
| Handler | `src/handler.handler` |
| Memory | 512 MB |
| Timeout | 30 seconds |
| Region | `eu-north-1` |

Configure these environment variables:

- `AWS_REGION=eu-north-1`
- `BACKUP_BUCKET`
- `BACKUP_PREFIX=viopoint`
- `BACKUP_KMS_KEY_ARN`
- `SUPABASE_URL`
- `SUPABASE_PUBLISHABLE_KEY`
- `API_DATABASE_URL_PARAMETER=/viopoint/backup/api_database_url`
- `CODEBUILD_PROJECT_NAME=viopoint-backup-worker`
- `ALLOWED_ORIGIN`

Use the actual frontend origin for `ALLOWED_ORIGIN`.

For the final custom domain, this should be:

`https://backup.viopoint.co.ke`

If testing through the Amplify hostname before attaching the custom domain, configure the actual Amplify origin instead.

### Lambda IAM permissions

The Lambda role needs:

- `ssm:GetParameter` on `/viopoint/backup/api_database_url`.
- Required KMS decrypt permission for the SSM SecureString.
- `s3:ListBucket` restricted to `viopoint/backups/*` and `viopoint/jobs/*`.
- `s3:GetObject` on those prefixes.
- `s3:PutObject` on `viopoint/jobs/*`.
- KMS permissions required to read encrypted S3 objects and write job records.
- `codebuild:StartBuild` on the one worker project.
- `codebuild:BatchGetBuilds` on the one worker project.
- CloudWatch Logs permissions.

If manual backup deletion is enabled, Lambda additionally needs:

- `s3:ListBucketVersions` on the bucket, restricted to the backup prefix where supported.
- `s3:DeleteObjectVersion` on the backup prefix.

Do not grant Lambda broad bucket-wide deletion permissions.

The API database role remains read-only. Do not add database write grants.

### API pagination blocker

The current Lambda history implementation reads backup manifests and job records from S3. It scans these objects rather than providing a fully paginated history API.

As backup history grows, this may exceed the 30-second Lambda timeout.

Before production deployment, implement and test paginated history retrieval or an indexed backup-history design.

Do not assume that a larger Lambda timeout alone solves this problem.

## 7. Configure API Gateway

Create an API Gateway HTTP API with Lambda proxy integration.

Configure the API routes used by the frontend:

- `GET /health`
- `GET /summary`
- `GET /schools`
- `GET /backups`
- `POST /backups`
- `POST /restore/preview`
- `POST /restore/execute`
- `DELETE /backups/{backupId}`

Configure CORS for the actual frontend origin.

Allowed headers:

- `authorization`
- `content-type`

Allowed methods:

- `GET`
- `POST`
- `DELETE`
- `OPTIONS`

Lambda validates the Supabase access token and checks platform-administrator membership.

Protected routes must not be made publicly accessible.

Copy the API Gateway HTTPS invoke URL into:

`public/config.js`

Set it as `API_BASE_URL`.

The Supabase publishable key may be present in browser configuration. Never expose database passwords, service-role keys or AWS credentials in frontend files.

## 8. Host the frontend separately

Use the separate Amplify application:

`viopoint-backup-console`

Do not replace or modify the existing VioPoint portal Amplify application.

Publish the contents of `public/`.

Attach the custom domain:

`backup.viopoint.co.ke`

Before publishing, verify:

- `API_BASE_URL` points to the correct API Gateway endpoint.
- `SUPABASE_URL` is correct.
- The publishable key is correct.
- The frontend uses the correct API origin.
- No database credentials or AWS credentials appear in browser files.

## 9. Scheduled full backups

The intended backup frequency is once every three days.

Use EventBridge Scheduler with:

`rate(3 days)`

The schedule must start the CodeBuild project with:

`BACKUP_SCOPE=all`

The scheduler role needs only `codebuild:StartBuild` on the backup worker project and the permissions required for its execution.

Do not enable the schedule during initial deployment.

Enable it only after the full backup process has passed testing and its recurring cost has been reviewed.

## 10. Testing requirements

Before production use:

1. Confirm the Lambda health endpoint responds correctly.
2. Confirm a platform administrator can authenticate.
3. Confirm a non-administrator cannot access protected routes.
4. Confirm the API can retrieve schools and backup history.
5. Run a full public-schema backup.
6. Confirm the archive and manifest exist in the private S3 bucket.
7. Confirm SSE-KMS encryption is applied.
8. Confirm the SHA-256 round-trip verification succeeds.
9. Inspect CodeBuild logs for credential exposure.
10. Confirm failed jobs are reported correctly.
11. Confirm manual deletion works only with the required confirmation and does not affect other backups.

For school backups, do not proceed until the school-data completeness review in Section 5 has passed.

## 11. Restore safety

Restore execution remains disabled.

The API intentionally returns HTTP 423 for:

`POST /restore/execute`

Do not remove this lock.

A future restore implementation must be developed and tested separately against a disposable staging database.

Testing must cover:

- Full database restore.
- School-only restore.
- Foreign-key dependencies and restore order.
- Triggers and RLS policies.
- Financial record reconciliation.
- Shared staff profiles.
- School-specific audit records.
- Global platform audit records.
- Auth accounts and sessions.
- Confirmation that other schools remain unchanged.

A school restore must preserve other schools, the school identity, Auth accounts, platform administrators, global platform data and shared profiles.

A pre-restore snapshot and financial reconciliation report must be created before any production restore.

External payment transactions must never be reversed automatically by restoring database records.

Never use `platform_delete_school()` as a substitute for a school restore.

## 12. Cost controls

Before creating AWS resources, estimate:

- KMS customer-managed key charges.
- S3 storage and versioning costs.
- S3 requests and data transfer.
- CodeBuild build minutes.
- Lambda requests and execution duration.
- API Gateway requests.
- CloudWatch log storage.
- EventBridge Scheduler charges.

The Supabase database is in another AWS region, so data transfer costs may apply depending on the connection path.

The backup retention policy is indefinite. Storage usage will therefore grow over time.

Start with a manual test backup, measure its actual compressed size and execution duration, then estimate monthly and annual storage costs.

Configure AWS Budgets and billing alerts before enabling recurring backups.

Do not create chargeable resources until the cost estimate has been reviewed and approved.

---

## Final deployment status

The following items must be completed before production deployment:

- [ ] Verify the complete school-data export model.
- [ ] Correct and test Lambda backup-history pagination.
- [ ] Verify worker cleanup and failure handling.
- [ ] Review CodeBuild and Lambda IAM policies.
- [ ] Verify S3 bucket and KMS key policies.
- [ ] Test a full backup in a controlled environment.
- [ ] Review AWS costs and approve the resource plan.
- [ ] Complete staging restore testing before implementing production restore.
- [ ] Enable the three-day schedule only after successful testing.

**Production restore remains disabled until a separately reviewed restore implementation is ready.**
