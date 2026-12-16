#!/bin/sh
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
end $$;
create schema if not exists auth;
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;
create table if not exists public.schema_migrations (
  version text primary key,
  applied_at timestamptz not null default now()
);
SQL

for f in $(find /migrations -maxdepth 1 -type f -name '*.sql' ! -name '*.down.sql' | sort); do
  version="$(basename "$f")"
  already_applied="$(psql -tAc "select 1 from public.schema_migrations where version = '$version';" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB")"
  if [ "$already_applied" = "1" ]; then
    echo "Skipping already-applied migration: $version"
    continue
  fi
  echo "Applying migration: $version"
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
BEGIN;
\i $f
INSERT INTO public.schema_migrations(version) VALUES ('$version') ON CONFLICT (version) DO NOTHING;
COMMIT;
SQL
done
