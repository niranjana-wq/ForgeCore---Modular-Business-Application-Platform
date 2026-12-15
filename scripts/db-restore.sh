#!/usr/bin/env bash
set -euo pipefail

BACKUP_FILE="${1:-}"
DATABASE_URL="${2:-${DATABASE_URL:-}}"

if [[ -z "$BACKUP_FILE" ]]; then
  echo "ERROR: Backup file path is required as first argument." >&2
  exit 1
fi
if [[ ! -f "$BACKUP_FILE" ]]; then
  echo "ERROR: Backup file not found: ${BACKUP_FILE}" >&2
  exit 1
fi
if [[ -z "$DATABASE_URL" ]]; then
  echo "ERROR: DATABASE_URL is required (pass as second arg or env var)." >&2
  exit 1
fi

echo "Restoring PostgreSQL backup from ${BACKUP_FILE}..."
pg_restore --clean --if-exists --no-owner --no-acl --dbname="$DATABASE_URL" "$BACKUP_FILE"
echo "Restore completed successfully."
