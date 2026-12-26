#!/usr/bin/env bash
set -euo pipefail

# Build an AWS Lambda deployment ZIP from this backend directory.
# Run from any working directory: bash backend/build-lambda.sh (repo root)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$SCRIPT_DIR"

if ! command -v npm >/dev/null 2>&1; then
  echo "ERROR: npm is required. Run this in AWS CloudShell or a Node.js 22+ environment." >&2
  exit 1
fi
if ! command -v zip >/dev/null 2>&1; then
  echo "ERROR: zip is required to create the Lambda deployment archive." >&2
  exit 1
fi

node --version
npm --version
npm install --omit=dev
npm run check

OUT="$REPO_ROOT/viopoint-backup-api.zip"
rm -f "$OUT"
zip -qr "$OUT" src package.json node_modules

echo "Lambda deployment package created: $OUT"
echo "Configure Lambda handler as: src/handler.handler"
echo "Do not commit this ZIP or node_modules unless you intentionally want to store build artifacts."
