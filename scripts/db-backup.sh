#!/usr/bin/env bash
set -euo pipefail

DATABASE_URL="${1:-${DATABASE_URL:-}}"
OUTPUT_DIR="${2:-./backups}"

if [[ -z "$DATABASE_URL" ]]; then
  echo "ERROR: DATABASE_URL is required (pass as first arg or env var)." >&2
  exit 1
fi

mkdir -p "$OUTPUT_DIR"
TIMESTAMP="$(date -u +%Y%m%d_%H%M%S)"
OUT_FILE="${OUTPUT_DIR%/}/forgecore_${TIMESTAMP}.dump"

echo "Creating PostgreSQL custom-format backup at ${OUT_FILE}..."
pg_dump --format=custom --no-owner --no-acl --file="$OUT_FILE" "$DATABASE_URL"
echo "Backup completed: ${OUT_FILE}"
