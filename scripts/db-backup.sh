#!/usr/bin/env bash
set -euo pipefail

DATABASE_URL="${1:-${DATABASE_URL:-}}"
OUTPUT_DIR="${2:-./backups}"

if [[ -z "$DATABASE_URL" ]]; then
  echo "ERROR: DATABASE_URL is required (pass as first arg or env var)." >&2
  exit 1
fi

PG_DUMP_BIN="pg_dump"
if command -v psql >/dev/null 2>&1; then
  SERVER_MAJOR="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -tAc "SELECT (current_setting('server_version_num')::int / 10000);" | tr -d '[:space:]')"
  if [[ -n "$SERVER_MAJOR" && -x "/usr/lib/postgresql/${SERVER_MAJOR}/bin/pg_dump" ]]; then
    PG_DUMP_BIN="/usr/lib/postgresql/${SERVER_MAJOR}/bin/pg_dump"
  fi
  CLIENT_MAJOR="$("$PG_DUMP_BIN" --version | sed -n 's/.*(PostgreSQL) \([0-9][0-9]*\).*/\1/p' | head -n 1)"
  if [[ -n "$SERVER_MAJOR" && -n "$CLIENT_MAJOR" && "$CLIENT_MAJOR" -gt "$SERVER_MAJOR" ]]; then
    echo "ERROR: pg_dump major version ($CLIENT_MAJOR) is newer than PostgreSQL server major version ($SERVER_MAJOR); install postgresql-client-${SERVER_MAJOR}." >&2
    exit 1
  fi
fi

mkdir -p "$OUTPUT_DIR"
TIMESTAMP="$(date -u +%Y%m%d_%H%M%S)"
OUT_FILE="${OUTPUT_DIR%/}/forgecore_${TIMESTAMP}.dump"

echo "Creating PostgreSQL custom-format backup at ${OUT_FILE} using $("$PG_DUMP_BIN" --version)..."
"$PG_DUMP_BIN" --format=custom --no-owner --no-acl --file="$OUT_FILE" "$DATABASE_URL"
echo "Backup completed: ${OUT_FILE}"
