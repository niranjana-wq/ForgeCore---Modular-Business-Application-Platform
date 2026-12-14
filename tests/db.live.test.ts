import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { Pool } from 'pg';

const DATABASE_URL = process.env.DATABASE_URL?.trim();

test('Live PostgreSQL: migrations up/down, RLS cross-tenant isolation, and audit immutability', async (t) => {
  if (!DATABASE_URL) {
    t.skip('DATABASE_URL not set; skipping live PostgreSQL RLS and migration tests.');
    return;
  }

  const pool = new Pool({ connectionString: DATABASE_URL });
  const client = await pool.connect();

  try {
    // Ensure Supabase-compatible roles and auth.uid() stub exist on plain PostgreSQL 16 test DBs
    await client.query(`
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
    `);

    const migrationsDir = path.resolve(process.cwd(), 'supabase/migrations');
    const upFiles = (await fs.readdir(migrationsDir))
      .filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql'))
      .sort();

    // Apply all up migrations (001 through 006)
    for (const file of upFiles) {
      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      await client.query(sql);
    }

    // Seed two isolated organizations + records
    const orgARes = await client.query<{ id: number }>(
      `insert into public.organizations (name, slug, app_profile)
       values ('Live Test Org A', 'live-test-org-a', 'leadflow')
       on conflict (slug) do update set name = excluded.name
       returning id`,
    );
    const orgBRes = await client.query<{ id: number }>(
      `insert into public.organizations (name, slug, app_profile)
       values ('Live Test Org B', 'live-test-org-b', 'hrflow')
       on conflict (slug) do update set name = excluded.name
       returning id`,
    );
    const orgA = Number(orgARes.rows[0].id);
    const orgB = Number(orgBRes.rows[0].id);

    await client.query(
      `insert into public.tenant_records (organization_id, module_key, title, status, created_by_uid)
       values ($1, 'variation.leadflow', 'Org A Lead', 'new', 'uid-a'),
              ($2, 'variation.hrflow', 'Org B Leave', 'submitted', 'uid-b')`,
      [orgA, orgB],
    );

    // Create an unprivileged role (RLS is bypassed by table owner/superuser unless tested as non-owner)
    await client.query(`
      do $$ begin
        if not exists (select 1 from pg_roles where rolname = 'forgecore_app_user') then
          create role forgecore_app_user nologin;
        end if;
      end $$;
      grant usage on schema public to forgecore_app_user;
      grant select, insert, update, delete on all tables in schema public to forgecore_app_user;
    `);

    // Verify RLS isolates tenant_records when app.organization_id = orgA
    await client.query('begin');
    await client.query('set local role forgecore_app_user');
    await client.query(`select set_config('app.organization_id', $1, true)`, [String(orgA)]);
    const scopedRows = await client.query<{ organization_id: number; title: string }>(
      'select organization_id, title from public.tenant_records',
    );
    assert.ok(scopedRows.rows.every((r) => Number(r.organization_id) === orgA));
    assert.equal(
      scopedRows.rows.some((r) => r.title === 'Org B Leave'),
      false,
      'RLS must block Org B records when app.organization_id is Org A',
    );
    await client.query('commit');

    // Verify audit_logs immutability trigger blocks UPDATE and DELETE
    const auditIns = await client.query<{ id: number }>(
      `insert into public.audit_logs (organization_id, actor_email, action, resource_type, resource_id, correlation_id)
       values ($1, 'sec@test.local', 'test.event', 'record', '1', 'corr-live-1')
       returning id`,
      [orgA],
    );
    const auditId = Number(auditIns.rows[0].id);
    await assert.rejects(
      () => client.query('update public.audit_logs set action = $1 where id = $2', ['tampered', auditId]),
      /append-only/,
    );
    await assert.rejects(
      () => client.query('delete from public.audit_logs where id = $1', [auditId]),
      /append-only/,
    );

    // Test all down migrations in reverse order, then re-apply up migrations
    const downFiles = upFiles
      .slice()
      .reverse()
      .map((f) => f.replace(/\.sql$/, '.down.sql'));
    for (const downFile of downFiles) {
      const sql = await fs.readFile(path.join(migrationsDir, downFile), 'utf8');
      await client.query(sql);
    }
    for (const file of upFiles) {
      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      await client.query(sql);
    }
  } finally {
    client.release();
    await pool.end();
  }
});
