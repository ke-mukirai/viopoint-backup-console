
#!/usr/bin/env python3
"""Create database-only VioPoint backups and upload them to private SSE-KMS S3."""

import datetime as dt
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import uuid
from pathlib import Path

PROJECT_REF = "ufwtzahdrtcvnsoswhfq"

LIMITATIONS = [
    "The full export covers the PostgreSQL public schema, including tables with and without school_id.",
    "Supabase-managed auth and storage schemas are excluded by Supabase CLI; Auth users, identities and sessions are not included.",
    "Supabase Storage file contents are not included.",
    "Individual-school backups are temporarily disabled pending a verified school-data relationship map and staging tests.",
    "This archive is an export; automated restore execution is not enabled."
]


def run(args, *, stdout=None):
    """Run a command and stop immediately if it fails."""
    subprocess.run(args, check=True, stdout=stdout)


def sha256_file(path):
    """Calculate SHA-256 without loading the entire file into memory."""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def valid_uuid(value):
    try:
        uuid.UUID(value)
        return True
    except (ValueError, TypeError, AttributeError):
        return False


def main():
    required = [
        "DATABASE_URL",
        "BACKUP_BUCKET",
        "BACKUP_SCOPE",
        "BACKUP_KMS_KEY_ARN"
    ]

    missing = [name for name in required if not os.environ.get(name)]
    if missing:
        raise RuntimeError(
            "Missing required worker configuration: " + ", ".join(missing)
        )

    scope = os.environ["BACKUP_SCOPE"].strip().lower()

    if scope not in ("all", "school"):
        raise ValueError("BACKUP_SCOPE must be all or school")

    # Block school backups until their full data relationships are verified.
    if scope == "school":
        raise RuntimeError(
            "Individual-school backups are temporarily disabled. "
            "The school-data relationship map and staging validation "
            "must be completed before enabling them."
        )

    backup_id = os.environ.get("BACKUP_ID") or str(uuid.uuid4())

    if not valid_uuid(backup_id):
        raise ValueError("BACKUP_ID must be a valid UUID")

    db_url = os.environ["DATABASE_URL"]
    bucket = os.environ["BACKUP_BUCKET"]
    kms = os.environ["BACKUP_KMS_KEY_ARN"]
    prefix = os.environ.get("BACKUP_PREFIX", "viopoint").strip("/")

    if not prefix:
        raise ValueError("BACKUP_PREFIX cannot be empty")

    object_prefix = f"{prefix}/backups/{backup_id}"
    artifact_key = f"{object_prefix}/backup.tar.gz"

    root = Path(tempfile.mkdtemp(prefix="viopoint-backup-"))

    try:
        work = root / "payload"
        work.mkdir()

        schema_file = work / "schema.sql"
        data_file = work / "data.sql"
        roles_file = work / "roles.sql"

        remote = f"--remote={db_url}"

        print("Starting full public-schema backup...")

        # Export public schema definitions.
        run([
            "supabase", "db", "dump",
            remote,
            "--schema", "public",
            "-f", str(schema_file)
        ])

        if not schema_file.is_file() or schema_file.stat().st_size == 0:
            raise RuntimeError("Schema export is missing or empty")

        # Export data from all public tables, including tables without school_id.
        run([
            "supabase", "db", "dump",
            remote,
            "--schema", "public",
            "--data-only",
            "--use-copy",
            "-f", str(data_file)
        ])

        if not data_file.is_file() or data_file.stat().st_size == 0:
            raise RuntimeError("Data export is missing or empty")

        # Export custom database roles separately.
        run([
            "supabase", "db", "dump",
            remote,
            "--role-only",
            "-f", str(roles_file)
        ])

        if not roles_file.is_file():
            raise RuntimeError("Roles export file was not created")

        created = dt.datetime.now(dt.timezone.utc).isoformat()

        backup_info = (
            "VioPoint database backup\n"
            f"Created UTC: {created}\n"
            "Scope: full public schema\n"
            f"Project reference: {PROJECT_REF}\n\n"
            "This archive contains public schema definitions, public table data "
            "and custom database roles.\n"
            "It excludes Supabase-managed Auth and Storage schemas and "
            "Storage file contents.\n"
            "It is an export, not an automated restore command.\n"
            "Restore execution is intentionally disabled pending isolated "
            "staging validation.\n"
        )

        (work / "BACKUP-INFO.txt").write_text(
            backup_info,
            encoding="utf-8"
        )

        print("Creating compressed archive...")

        archive = root / "backup.tar.gz"

        with tarfile.open(
            archive,
            "w:gz",
            compresslevel=6
        ) as tar:
            tar.add(work, arcname="viopoint-backup")

        if not archive.is_file() or archive.stat().st_size == 0:
            raise RuntimeError("Backup archive is missing or empty")

        digest = sha256_file(archive)
        size = archive.stat().st_size

        print("Uploading encrypted backup to S3...")

        run([
            "aws", "s3", "cp",
            str(archive),
            f"s3://{bucket}/{artifact_key}",
            "--sse", "aws:kms",
            "--sse-kms-key-id", kms,
            "--metadata", f"sha256={digest}",
            "--only-show-errors"
        ])

        # Download the uploaded object and verify its contents.
        print("Verifying uploaded backup...")

        downloaded = root / "s3-roundtrip.tar.gz"

        run([
            "aws", "s3", "cp",
            f"s3://{bucket}/{artifact_key}",
            str(downloaded),
            "--only-show-errors"
        ])

        roundtrip_digest = sha256_file(downloaded)

        if roundtrip_digest != digest:
            raise RuntimeError(
                "S3 round-trip SHA-256 verification failed. "
                "The manifest will not be published."
            )

        # Publish the manifest only after successful verification.
        manifest = {
            "backupId": backup_id,
            "scope": "all",
            "schoolId": None,
            "projectRef": PROJECT_REF,
            "requestedBy": (
                os.environ.get("REQUESTED_BY")
                or "scheduled-backup"
            ),
            "postgresMajor": "17",
            "createdAt": created,
            "status": "stored",
            "checksumVerified": True,
            "restoreVerified": False,
            "bytes": size,
            "sha256": digest,
            "artifactKey": artifact_key,
            "format": "tar.gz",
            "formatVersion": 1,
            "tableCounts": {
                "scope": "all public schema tables",
                "rowCountsCollected": False
            },
            "limitations": LIMITATIONS,
            "restoreExecutionEnabled": False
        }

        manifest_path = root / "manifest.json"

        manifest_path.write_text(
            json.dumps(manifest, indent=2) + "\n",
            encoding="utf-8"
        )

        run([
            "aws", "s3", "cp",
            str(manifest_path),
            f"s3://{bucket}/{object_prefix}/manifest.json",
            "--sse", "aws:kms",
            "--sse-kms-key-id", kms,
            "--content-type", "application/json",
            "--only-show-errors"
        ])

        print(json.dumps({
            "backupId": backup_id,
            "scope": "all",
            "status": "uploaded",
            "checksumVerified": True,
            "bytes": size,
            "sha256": digest
        }))

    finally:
        # Clean temporary files whether the backup succeeds or fails.
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(
            f"Backup worker failed: {type(exc).__name__}: {exc}",
            file=sys.stderr
        )
        sys.exit(1)
