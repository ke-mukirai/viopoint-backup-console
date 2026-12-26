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
    "This export covers the PostgreSQL public schema only.",
    "Supabase-managed auth and storage schemas are excluded by Supabase CLI; Auth users/sessions are not included.",
    "Supabase Storage file contents are not included; only database metadata in public tables is included.",
    "School-level export contains rows from public tables that have a school_id column, plus a school identity snapshot.",
    "School restore is not enabled. Do not treat a school export as a directly executable restore script."
]


def run(args, *, env=None, stdout=None):
    subprocess.run(args, check=True, env=env, stdout=stdout)


def psql(database_url, sql, *, output=None):
    args = ["psql", database_url, "-X", "-v", "ON_ERROR_STOP=1", "-q", "-A", "-t", "-c", sql]
    if output is None:
        result = subprocess.run(args, check=True, text=True, stdout=subprocess.PIPE)
        return result.stdout.strip()
    with output.open("w", encoding="utf-8") as handle:
        run(args, stdout=handle)
    return None


def export_school(database_url, school_id, work):
    if not re.fullmatch(r"[0-9a-fA-F-]{36}", school_id):
        raise ValueError("Invalid school UUID")
    export_dir = work / "school-data"
    export_dir.mkdir(parents=True)
    # Table names originate only from information_schema and are additionally validated.
    table_names = psql(database_url, "SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name WHERE c.table_schema='public' AND c.column_name='school_id' AND t.table_type='BASE TABLE' GROUP BY c.table_name ORDER BY c.table_name").splitlines()
    counts = {}
    for table in table_names:
        if not re.fullmatch(r"[a-zA-Z0-9_]+", table):
            raise ValueError(f"Unexpected table identifier: {table!r}")
        file_path = export_dir / f"{table}.jsonl"
        sql = (
            "COPY (SELECT row_to_json(t)::text FROM public.\"" + table + "\" AS t "
            "WHERE school_id = '" + school_id + "'::uuid) TO STDOUT"
        )
        psql(database_url, sql, output=file_path)
        count_text = psql(database_url, "SELECT count(*) FROM public.\"" + table + "\" WHERE school_id='" + school_id + "'::uuid")
        count = int(count_text or 0)
        counts[table] = count
        if count == 0:
            file_path.unlink(missing_ok=True)
    school_json = psql(database_url, "SELECT coalesce((SELECT to_jsonb(s)::text FROM public.schools s WHERE id='" + school_id + "'::uuid), 'null')")
    (work / "school.json").write_text(school_json + "\n", encoding="utf-8")
    (work / "table_counts.json").write_text(json.dumps(counts, indent=2) + "\n", encoding="utf-8")
    return counts


def main():
    required = ["DATABASE_URL", "BACKUP_BUCKET", "BACKUP_SCOPE", "BACKUP_KMS_KEY_ARN"]
    missing = [name for name in required if not os.environ.get(name)]
    if missing:
        raise RuntimeError("Missing required worker configuration: " + ", ".join(missing))
    scope = os.environ["BACKUP_SCOPE"]
    if scope not in ("all", "school"):
        raise ValueError("BACKUP_SCOPE must be all or school")
    backup_id = os.environ.get("BACKUP_ID") or str(uuid.uuid4())
    if not re.fullmatch(r"[0-9a-fA-F-]{36}", backup_id):
        raise ValueError("BACKUP_ID must be a UUID")
    school_id = os.environ.get("SCHOOL_ID", "")
    if scope == "school" and not school_id:
        raise ValueError("SCHOOL_ID is required for a school backup")

    root = Path(tempfile.mkdtemp(prefix="viopoint-backup-"))
    work = root / "payload"
    work.mkdir()
    db_url = os.environ["DATABASE_URL"]
    # Supabase CLI v3 requires an explicit --remote target; it must never default to local.
    run(["supabase", "db", "dump", f"--remote={db_url}", "--schema", "public", "-f", str(work / "schema.sql")])
    table_counts = {}
    if scope == "all":
        run(["supabase", "db", "dump", f"--remote={db_url}", "--schema", "public", "--data-only", "--use-copy", "-f", str(work / "data.sql")])
        run(["supabase", "db", "dump", f"--remote={db_url}", "--role-only", "-f", str(work / "roles.sql")])
        table_counts = {"scope": "all public schema tables; row counts not collected in this export"}
    else:
        table_counts = export_school(db_url, school_id, work)

    (work / "BACKUP-INFO.txt").write_text(
        "VioPoint database backup\n"
        f"Created UTC: {dt.datetime.now(dt.timezone.utc).isoformat()}\n"
        f"Scope: {'full public schema' if scope == 'all' else 'single school'}\n"
        f"School ID: {school_id or 'N/A'}\n\n"
        "This archive is an export, not an automated restore command. Restore execution is intentionally disabled pending isolated staging validation.\n"
        "See manifest.json for scope and limitations.\n",
        encoding="utf-8"
    )
    archive = root / "backup.tar.gz"
    with tarfile.open(archive, "w:gz", compresslevel=6) as tar:
        tar.add(work, arcname="viopoint-backup")
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    size = archive.stat().st_size
    created = dt.datetime.now(dt.timezone.utc).isoformat()
    prefix = os.environ.get("BACKUP_PREFIX", "viopoint").strip("/")
    object_prefix = f"{prefix}/backups/{backup_id}"
    artifact_key = f"{object_prefix}/backup.tar.gz"
    manifest = {
        "backupId": backup_id,
        "scope": scope,
        "schoolId": school_id or None,
        "projectRef": PROJECT_REF,
        "requestedBy": os.environ.get("REQUESTED_BY") or "scheduled-backup",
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
        "tableCounts": table_counts,
        "limitations": LIMITATIONS,
        "restoreExecutionEnabled": False
    }
    manifest_path = root / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    bucket = os.environ["BACKUP_BUCKET"]
    kms = os.environ["BACKUP_KMS_KEY_ARN"]
    run(["aws", "s3", "cp", str(archive), f"s3://{bucket}/{artifact_key}", "--sse", "aws:kms", "--sse-kms-key-id", kms, "--metadata", f"sha256={digest}", "--only-show-errors"])
    # Read the uploaded object back and compare its digest before publishing the manifest.
    downloaded = root / "s3-roundtrip.tar.gz"
    run(["aws", "s3", "cp", f"s3://{bucket}/{artifact_key}", str(downloaded), "--only-show-errors"])
    roundtrip_digest = hashlib.sha256(downloaded.read_bytes()).hexdigest()
    if roundtrip_digest != digest:
        raise RuntimeError("S3 round-trip SHA-256 verification failed; manifest was not published")
    run(["aws", "s3", "cp", str(manifest_path), f"s3://{bucket}/{object_prefix}/manifest.json", "--sse", "aws:kms", "--sse-kms-key-id", kms, "--content-type", "application/json", "--only-show-errors"])
    print(json.dumps({"backupId": backup_id, "scope": scope, "status": "uploaded", "bytes": size, "sha256": digest}))
    shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"Backup worker failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        sys.exit(1)
