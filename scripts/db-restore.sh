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
PG_RESTORE_BIN="pg_restore"
RESTORE_FLAGS=(--no-owner --no-acl --exit-on-error)
if command -v psql >/dev/null 2>&1; then
  SERVER_MAJOR="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -tAc "SELECT (current_setting('server_version_num')::int / 10000);" | tr -d '[:space:]')"
  if [[ -n "$SERVER_MAJOR" && -x "/usr/lib/postgresql/${SERVER_MAJOR}/bin/pg_restore" ]]; then
    PG_RESTORE_BIN="/usr/lib/postgresql/${SERVER_MAJOR}/bin/pg_restore"
  fi
  CLIENT_MAJOR="$("$PG_RESTORE_BIN" --version | sed -n 's/.*(PostgreSQL) \([0-9][0-9]*\).*/\1/p' | head -n 1)"
  if [[ -n "$SERVER_MAJOR" && -n "$CLIENT_MAJOR" && "$CLIENT_MAJOR" -gt "$SERVER_MAJOR" ]]; then
    echo "ERROR: pg_restore major version ($CLIENT_MAJOR) is newer than PostgreSQL server major version ($SERVER_MAJOR); install postgresql-client-${SERVER_MAJOR}." >&2
    exit 1
  fi
  EXISTING_OBJECTS="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -tAc "
    SELECT (
      (SELECT count(*)
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'auth')
         AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S'))
      +
      (SELECT count(*)
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public', 'auth'))
    );
  " | tr -d '[:space:]')"
  if [[ -n "$EXISTING_OBJECTS" && "$EXISTING_OBJECTS" -gt 0 ]]; then
    RESTORE_FLAGS+=(--clean --if-exists)
  fi
else
  RESTORE_FLAGS+=(--clean --if-exists)
fi

"$PG_RESTORE_BIN" "${RESTORE_FLAGS[@]}" --dbname="$DATABASE_URL" "$BACKUP_FILE"
echo "Restore completed successfully."
