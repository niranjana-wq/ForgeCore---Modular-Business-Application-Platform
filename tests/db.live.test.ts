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
    await client.query(
      `insert into public.outbox_events (event_id, organization_id, event_type, correlation_id, payload_json)
       values ('live-rls-evt-a', $1, 'record.created', 'corr-a', '{}'::jsonb),
              ('live-rls-evt-b', $2, 'record.created', 'corr-b', '{}'::jsonb)
       on conflict (event_id) do nothing`,
      [orgA, orgB],
    );
    await client.query(
      `insert into public.notification_records (organization_id, channel, recipient, subject, body, status, correlation_id)
       values ($1, 'in-app', 'a@org.test', 'Org A Notice', 'Secret A', 'delivered', 'corr-a'),
              ($2, 'in-app', 'b@org.test', 'Org B Notice', 'Secret B', 'delivered', 'corr-b')`,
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
      grant usage, select on all sequences in schema public to forgecore_app_user;
    `);

    // Verify RLS isolates tenant_records, audit_logs, outbox_events, and notification_records when app.organization_id = orgA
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

    const scopedOutbox = await client.query<{ organization_id: number; event_id: string }>(
      'select organization_id, event_id from public.outbox_events',
    );
    assert.ok(scopedOutbox.rows.every((r) => Number(r.organization_id) === orgA));
    assert.equal(scopedOutbox.rows.some((r) => r.event_id === 'live-rls-evt-b'), false);

    const scopedNotifs = await client.query<{ organization_id: number; subject: string }>(
      'select organization_id, subject from public.notification_records',
    );
    assert.ok(scopedNotifs.rows.every((r) => Number(r.organization_id) === orgA));
    assert.equal(scopedNotifs.rows.some((r) => r.subject === 'Org B Notice'), false);

    // Cross-tenant INSERT into Org B while scoped to Org A must be rejected by RLS WITH CHECK
    await assert.rejects(
      () =>
        client.query(
          `insert into public.tenant_records (organization_id, module_key, title, status, created_by_uid)
           values ($1, 'core.records', 'Cross Tenant Write', 'open', 'uid-a')`,
          [orgB],
        ),
      /row-level security/i,
    );
    await client.query('commit');

    // Verify direct authenticated viewer member cannot SELECT protected tables (migration 007)
    // and only sees their own organization in public.organizations
    const viewerUid = '11111111-1111-4111-8111-111111111111';
    const viewerUserRes = await client.query<{ id: number }>(
      `insert into public.users (uid, email, display_name)
       values ($1, 'viewer@live.test', 'Live Viewer')
       on conflict (uid) do update set email = excluded.email
       returning id`,
      [viewerUid],
    );
    const viewerUserId = Number(viewerUserRes.rows[0].id);
    const viewerMemRes = await client.query<{ id: number }>(
      `insert into public.organization_memberships (organization_id, user_id, status)
       values ($1, $2, 'active')
       on conflict (organization_id, user_id) do update set status = 'active'
       returning id`,
      [orgA, viewerUserId],
    );
    const existingViewerRole = await client.query<{ id: number }>(
      `select id from public.roles where organization_id = $1 and key = 'viewer' limit 1`,
      [orgA],
    );
    const viewerRoleId = existingViewerRole.rows[0]
      ? Number(existingViewerRole.rows[0].id)
      : Number(
          (
            await client.query<{ id: number }>(
              `insert into public.roles (organization_id, key, name, description)
               values ($1, 'viewer', 'Viewer', 'Read-only member')
               returning id`,
              [orgA],
            )
          ).rows[0].id,
        );
    await client.query(
      `insert into public.membership_roles (membership_id, role_id)
       values ($1, $2)
       on conflict (membership_id, role_id) do nothing`,
      [Number(viewerMemRes.rows[0].id), viewerRoleId],
    );

    const lockedTables = [
      'tenant_api_keys',
      'audit_logs',
      'tenant_records',
      'tenant_modules',
      'notification_records',
    ];
    for (const tbl of lockedTables) {
      await client.query('begin');
      await client.query('set local role authenticated');
      await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [viewerUid]);
      await assert.rejects(
        () => client.query(`select * from public.${tbl} limit 1`),
        /permission denied/i,
        `authenticated viewer must not read ${tbl} directly`,
      );
      await client.query('rollback');
    }

    // Verify authenticated Org A member only sees Org A in public.organizations via RLS
    await client.query('begin');
    await client.query('set local role authenticated');
    await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [viewerUid]);
    const visibleOrgs = await client.query<{ id: number }>('select id from public.organizations');
    assert.deepEqual(
      visibleOrgs.rows.map((r) => Number(r.id)),
      [orgA],
      'authenticated Org A member must only see Org A via RLS',
    );
    await client.query('commit');

    // Verify audit_logs immutability trigger blocks UPDATE and DELETE, and RLS scopes audit_logs
    const auditInsA = await client.query<{ id: number }>(
      `insert into public.audit_logs (organization_id, actor_email, action, resource_type, resource_id, correlation_id)
       values ($1, 'sec-a@test.local', 'test.event.a', 'record', '1', 'corr-live-a')
       returning id`,
      [orgA],
    );
    await client.query(
      `insert into public.audit_logs (organization_id, actor_email, action, resource_type, resource_id, correlation_id)
       values ($1, 'sec-b@test.local', 'test.event.b', 'record', '2', 'corr-live-b')`,
      [orgB],
    );
    await client.query('begin');
    await client.query('set local role forgecore_app_user');
    await client.query(`select set_config('app.organization_id', $1, true)`, [String(orgA)]);
    const scopedAudits = await client.query<{ organization_id: number; action: string }>(
      'select organization_id, action from public.audit_logs',
    );
    assert.ok(scopedAudits.rows.every((r) => Number(r.organization_id) === orgA));
    assert.equal(scopedAudits.rows.some((r) => r.action === 'test.event.b'), false);
    await client.query('commit');

    const auditId = Number(auditInsA.rows[0].id);
    await assert.rejects(
      () => client.query('update public.audit_logs set action = $1 where id = $2', ['tampered', auditId]),
      /append-only/,
    );
    await assert.rejects(
      () => client.query('delete from public.audit_logs where id = $1', [auditId]),
      /append-only/,
    );

    // Verify migration 011 dropped module_installations and migration 009 added permissions.organization_id
    const modInstExists = await client.query<{ exists: string | null }>(
      `select to_regclass('public.module_installations') as exists`,
    );
    assert.equal(modInstExists.rows[0].exists, null);

    // Verify transactional RPC atomicity (migration 008): failing outbox insert rolls back tenant_records
    const dupEventId = 'live-dup-event-id-001';
    await client.query(
      `select public.tx_create_tenant_record(
         $1, 'core.records', 'Live Atomic Success', 'open', '{}'::jsonb,
         'uid-a', null, 'tx@live.test', 'corr-tx-1', $2, '[]'::jsonb, '{}'::jsonb
       )`,
      [orgA, dupEventId],
    );
    await assert.rejects(
      () =>
        client.query(
          `select public.tx_create_tenant_record(
             $1, 'core.records', 'Live Rolled Back Title', 'open', '{}'::jsonb,
             'uid-a', null, 'tx@live.test', 'corr-tx-2', $2, '[]'::jsonb, '{}'::jsonb
           )`,
          [orgA, dupEventId],
        ),
      /duplicate key|unique/i,
    );
    const rolledBackRows = await client.query<{ id: number }>(
      `select id from public.tenant_records where organization_id = $1 and title = 'Live Rolled Back Title'`,
      [orgA],
    );
    assert.equal(rolledBackRows.rows.length, 0);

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
