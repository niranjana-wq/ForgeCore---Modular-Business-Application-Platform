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

    // Apply all up migrations (001 through 017)
    for (const file of upFiles) {
      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      await client.query(sql);
    }

    // Replicate Supabase default table SELECT privileges on non-revoked public tables for authenticated role
    // (Tables revoked in 006 and 007 intentionally remain ungranted to authenticated)
    await client.query(`
      grant usage on schema public to authenticated;
      grant select on table
        public.users,
        public.organizations,
        public.organization_memberships,
        public.roles,
        public.permissions
      to authenticated;
    `);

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

    // Verify fail-closed RLS for unprivileged role without direct-client policies (006 + 007)
    await client.query('begin');
    await client.query('set local role forgecore_app_user');
    await client.query(`select set_config('app.organization_id', $1, true)`, [String(orgA)]);
    const scopedRows = await client.query<{ organization_id: number; title: string }>(
      'select organization_id, title from public.tenant_records',
    );
    assert.equal(
      scopedRows.rows.length,
      0,
      'RLS enabled without permissive forgecore_app_user policy must fail closed (0 rows)',
    );

    const scopedOutbox = await client.query<{ organization_id: number; event_id: string }>(
      'select organization_id, event_id from public.outbox_events',
    );
    assert.equal(scopedOutbox.rows.length, 0);

    const scopedNotifs = await client.query<{ organization_id: number; subject: string }>(
      'select organization_id, subject from public.notification_records',
    );
    assert.equal(scopedNotifs.rows.length, 0);

    // Cross-tenant INSERT into Org B while scoped to Org A must be rejected by RLS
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

    // Verify direct authenticated viewer member cannot SELECT protected tables (migrations 006 & 007)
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
      'outbox_events',
      'integration_records',
      'background_jobs',
      'idempotency_keys',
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

    // Verify dual-org member is isolated by has_tenant_access() when app.organization_id is set
    const multiUid = '22222222-2222-4222-8222-222222222222';
    const multiUserRes = await client.query<{ id: number }>(
      `insert into public.users (uid, email, display_name)
       values ($1, 'multiorg@live.test', 'Dual Org Member')
       on conflict (uid) do update set email = excluded.email
       returning id`,
      [multiUid],
    );
    const multiUserId = Number(multiUserRes.rows[0].id);
    await client.query(
      `insert into public.organization_memberships (organization_id, user_id, status)
       values ($1, $3, 'active'), ($2, $3, 'active')
       on conflict (organization_id, user_id) do update set status = 'active'`,
      [orgA, orgB, multiUserId],
    );

    // Regression: duplicate (organization_id, user_id) membership must be rejected by unique constraint
    await assert.rejects(
      () =>
        client.query(
          `insert into public.organization_memberships (organization_id, user_id, status)
           values ($1, $2, 'active')`,
          [orgA, multiUserId],
        ),
      /unique|duplicate key/i,
      'duplicate membership for same (organization_id, user_id) must be rejected',
    );
    const dupCountRes = await client.query<{ cnt: number }>(
      `select count(*)::int as cnt
         from public.organization_memberships
        where organization_id = $1 and user_id = $2`,
      [orgA, multiUserId],
    );
    assert.equal(dupCountRes.rows[0].cnt, 1);

    await client.query('begin');
    await client.query('set local role authenticated');
    await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [multiUid]);

    // Without WHERE clause, RLS itself must return only multiUserId's memberships (never viewerUserId's Org A row)
    const rlsOnlyMemberships = await client.query<{ organization_id: number; user_id: number }>(
      'select organization_id, user_id from public.organization_memberships order by organization_id asc',
    );
    assert.deepEqual(
      rlsOnlyMemberships.rows.map((r) => ({
        organizationId: Number(r.organization_id),
        userId: Number(r.user_id),
      })),
      [orgA, orgB]
        .sort((a, b) => a - b)
        .map((id) => ({ organizationId: id, userId: multiUserId })),
      'dual-org member sees only their own two memberships when app.organization_id is unset',
    );

    // Explicitly filtered query for intended user matches
    const bothMemberships = await client.query<{ organization_id: number; user_id: number }>(
      'select organization_id, user_id from public.organization_memberships where user_id = $1 order by organization_id asc',
      [multiUserId],
    );
    assert.deepEqual(
      bothMemberships.rows.map((r) => Number(r.organization_id)),
      [orgA, orgB].sort((a, b) => a - b),
      'dual-org member sees both memberships when app.organization_id is unset',
    );
    assert.equal(
      bothMemberships.rows.every((r) => Number(r.user_id) === multiUserId),
      true,
    );

    // Cross-user isolation within same org: multiUid cannot see viewerUserId's Org A membership
    const otherUserRows = await client.query<{ id: number }>(
      'select id from public.organization_memberships where user_id = $1',
      [viewerUserId],
    );
    assert.equal(otherUserRows.rows.length, 0, 'member must not read another user membership via RLS');

    // app.organization_id = Org A isolates to Org A
    await client.query(`select set_config('app.organization_id', $1, true)`, [String(orgA)]);
    const scopedMembershipsA = await client.query<{ organization_id: number; user_id: number }>(
      'select organization_id, user_id from public.organization_memberships where user_id = $1',
      [multiUserId],
    );
    assert.deepEqual(
      scopedMembershipsA.rows.map((r) => ({
        organizationId: Number(r.organization_id),
        userId: Number(r.user_id),
      })),
      [{ organizationId: orgA, userId: multiUserId }],
      'has_tenant_access() must isolate dual-org member to app.organization_id = Org A',
    );

    // app.organization_id = Org B isolates to Org B
    await client.query(`select set_config('app.organization_id', $1, true)`, [String(orgB)]);
    const scopedMembershipsB = await client.query<{ organization_id: number; user_id: number }>(
      'select organization_id, user_id from public.organization_memberships where user_id = $1',
      [multiUserId],
    );
    assert.deepEqual(
      scopedMembershipsB.rows.map((r) => ({
        organizationId: Number(r.organization_id),
        userId: Number(r.user_id),
      })),
      [{ organizationId: orgB, userId: multiUserId }],
      'has_tenant_access() must isolate dual-org member to app.organization_id = Org B',
    );
    await client.query('commit');

    // Cross-tenant isolation for single-org viewerUid: never sees Org B whether app.organization_id is unset or set to Org B
    await client.query('begin');
    await client.query('set local role authenticated');
    await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [viewerUid]);
    const viewerUnscoped = await client.query<{ organization_id: number; user_id: number }>(
      'select organization_id, user_id from public.organization_memberships order by organization_id asc',
    );
    assert.deepEqual(
      viewerUnscoped.rows.map((r) => ({
        organizationId: Number(r.organization_id),
        userId: Number(r.user_id),
      })),
      [{ organizationId: orgA, userId: viewerUserId }],
      'single-org viewer sees only their own Org A membership when app.organization_id is unset',
    );
    await client.query(`select set_config('app.organization_id', $1, true)`, [String(orgB)]);
    const viewerCrossTenant = await client.query<{ organization_id: number }>(
      'select organization_id from public.organization_memberships',
    );
    assert.equal(
      viewerCrossTenant.rows.length,
      0,
      'single-org viewer scoped to foreign Org B must see 0 memberships',
    );
    await assert.rejects(
      () =>
        client.query(
          `insert into public.organization_memberships (organization_id, user_id, status)
           values ($1, $2, 'active')`,
          [orgB, viewerUserId],
        ),
      /permission denied/i,
      'authenticated user must not directly insert memberships into foreign org',
    );
    await client.query('rollback');

    // Verify audit_logs immutability trigger blocks UPDATE and DELETE, and RLS fails closed for unprivileged role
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
    assert.equal(scopedAudits.rows.length, 0);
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

    // Verify M1 migration 012: worker_nodes, rate_limit_buckets locked down & concurrent SKIP LOCKED claiming
    for (const m1Tbl of ['worker_nodes', 'rate_limit_buckets']) {
      await client.query('begin');
      await client.query('set local role authenticated');
      await assert.rejects(
        () => client.query(`select * from public.${m1Tbl} limit 1`),
        /permission denied/i,
        `authenticated user must not read ${m1Tbl}`,
      );
      await client.query('rollback');
    }

    // Seed 6 background jobs and claim concurrently across two separate DB connections
    for (let i = 0; i < 6; i += 1) {
      await client.query(
        `insert into public.background_jobs (organization_id, job_type, idempotency_key, correlation_id, status)
         values ($1, 'audit.digest', $2, 'corr-skip-locked', 'queued')`,
        [orgA, `live-skip-locked-${i}`],
      );
    }
    const client2 = await pool.connect();
    try {
      const [claim1, claim2] = await Promise.all([
        client.query<{ id: string }>(
          `select id from public.tx_claim_background_jobs('live-worker-1', 3, 30, $1)`,
          [orgA],
        ),
        client2.query<{ id: string }>(
          `select id from public.tx_claim_background_jobs('live-worker-2', 3, 30, $1)`,
          [orgA],
        ),
      ]);
      const ids1 = claim1.rows.map((r) => r.id);
      const ids2 = claim2.rows.map((r) => r.id);
      assert.equal(ids1.length + ids2.length, 6);
      assert.equal(new Set([...ids1, ...ids2]).size, 6, 'Concurrent SKIP LOCKED claims must never overlap');

      const hbRes = await client.query<{ ok: boolean }>(
        `select public.tx_heartbeat_background_job($1::uuid, 'live-worker-1', 45) as ok`,
        [ids1[0]],
      );
      assert.equal(hbRes.rows[0].ok, true);

      // Concurrent tx_claim_outbox_events SKIP LOCKED check across two DB connections
      for (let i = 0; i < 4; i += 1) {
        await client.query(
          `insert into public.outbox_events (event_id, organization_id, event_type, correlation_id, payload_json, status)
           values ($1, $2, 'record.created', 'corr-outbox-skip', '{}'::jsonb, 'pending')`,
          [`live-outbox-skip-${i}`, orgA],
        );
      }
      const [oc1, oc2] = await Promise.all([
        client.query<{ event_id: string }>(
          `select event_id from public.tx_claim_outbox_events('live-worker-1', 2, 30, $1)`,
          [orgA],
        ),
        client2.query<{ event_id: string }>(
          `select event_id from public.tx_claim_outbox_events('live-worker-2', 2, 30, $1)`,
          [orgA],
        ),
      ]);
      const oe1 = oc1.rows.map((r) => r.event_id);
      const oe2 = oc2.rows.map((r) => r.event_id);
      assert.equal(oe1.length + oe2.length, 4);
      assert.equal(new Set([...oe1, ...oe2]).size, 4, 'Concurrent outbox SKIP LOCKED claims must never overlap');
    } finally {
      client2.release();
    }

    await client.query(
      `select public.tx_upsert_worker_heartbeat('live-worker-1', 'ci-host', 1001, 'online', 5000, 30, '{"skipLocked":true}'::jsonb, 3, 0, 1, 0, 'local', 'dev-live-mac')`,
    );
    const workerRow = await client.query<{ jobs_completed: string; status: string; worker_mode: string; device_id: string | null }>(
      `select jobs_completed, status, worker_mode, device_id from public.worker_nodes where worker_id = 'live-worker-1'`,
    );
    assert.equal(workerRow.rows[0].status, 'online');
    assert.equal(Number(workerRow.rows[0].jobs_completed), 3);
    assert.equal(workerRow.rows[0].worker_mode, 'local');
    assert.equal(workerRow.rows[0].device_id, 'dev-live-mac');

    const rl1 = await client.query<{ res: { allowed: boolean; count: number; remaining: number } }>(
      `select public.tx_consume_rate_limit('live-test-key', 60000, 2) as res`,
    );
    const rl2 = await client.query<{ res: { allowed: boolean; count: number; remaining: number } }>(
      `select public.tx_consume_rate_limit('live-test-key', 60000, 2) as res`,
    );
    const rl3 = await client.query<{ res: { allowed: boolean; count: number; remaining: number } }>(
      `select public.tx_consume_rate_limit('live-test-key', 60000, 2) as res`,
    );
    assert.equal(rl1.rows[0].res.allowed, true);
    assert.equal(rl2.rows[0].res.allowed, true);
    assert.equal(rl3.rows[0].res.allowed, false);

    // Verify M2 migration 013 + M3 migration 014: paired_devices, sync_conflicts & ai_review_items locked down + tx_update_tenant_record optimistic concurrency
    for (const m23Tbl of ['paired_devices', 'sync_conflicts', 'ai_review_items']) {
      await client.query('begin');
      await client.query('set local role authenticated');
      await assert.rejects(
        () => client.query(`select * from public.${m23Tbl} limit 1`),
        /permission denied/i,
        `authenticated user must not read ${m23Tbl}`,
      );
      await client.query('rollback');
    }

    const versionedRecRes = await client.query<{ rec: { id: number; version: number } }>(
      `select public.tx_create_tenant_record(
         $1, 'core.records', 'M2 Versioned', 'open', '{}'::jsonb,
         'uid-a', null, 'tx@live.test', 'corr-m2-1', 'live-m2-evt-1', '[]'::jsonb, '{}'::jsonb
       ) as rec`,
      [orgA],
    );
    const vRecId = Number(versionedRecRes.rows[0].rec.id);
    assert.equal(Number(versionedRecRes.rows[0].rec.version), 1);

    const updatedRecRes = await client.query<{ rec: { version: number } }>(
      `select public.tx_update_tenant_record(
         $1, $2, 'M2 Versioned v2', null, false, '{}'::jsonb,
         null, 'tx@live.test', 'corr-m2-2', '[]'::jsonb, '{}'::jsonb, 1
       ) as rec`,
      [orgA, vRecId],
    );
    assert.equal(Number(updatedRecRes.rows[0].rec.version), 2);

    await assert.rejects(
      () =>
        client.query(
          `select public.tx_update_tenant_record(
             $1, $2, 'Stale Write', null, false, '{}'::jsonb,
             null, 'tx@live.test', 'corr-m2-3', '[]'::jsonb, '{}'::jsonb, 1
           )`,
          [orgA, vRecId],
        ),
      /VERSION_CONFLICT:2/,
    );

    // Verify M4 migration 015: local/cloud worker routing & capability matching
    await client.query(
      `insert into public.background_jobs
         (organization_id, job_type, idempotency_key, correlation_id, status, execution_target, target_device_id, required_capabilities)
       values
         ($1, 'audit.digest', 'live-local-job-1', 'corr-m4-1', 'queued', 'local', 'dev-live-mac', '["local_fs"]'::jsonb),
         ($1, 'audit.digest', 'live-cloud-job-1', 'corr-m4-2', 'queued', 'cloud', null, '[]'::jsonb)`,
      [orgA],
    );
    const cloudClaim = await client.query<{ idempotency_key: string }>(
      `select idempotency_key from public.tx_claim_background_jobs('live-cloud-w', 10, 30, $1, 'cloud', null, '["jobs"]'::jsonb)`,
      [orgA],
    );
    assert.deepEqual(
      cloudClaim.rows.map((r) => r.idempotency_key),
      ['live-cloud-job-1'],
      'Cloud worker must claim only cloud/any jobs and never local jobs',
    );
    const wrongDeviceClaim = await client.query<{ idempotency_key: string }>(
      `select idempotency_key from public.tx_claim_background_jobs('live-other-local-w', 10, 30, $1, 'local', 'dev-other-mac', '["jobs","local_fs"]'::jsonb)`,
      [orgA],
    );
    assert.deepEqual(
      wrongDeviceClaim.rows.map((r) => r.idempotency_key),
      [],
      'Mismatched local device must not claim dev-live-mac job',
    );
    const localClaim = await client.query<{ idempotency_key: string }>(
      `select idempotency_key from public.tx_claim_background_jobs('live-local-w', 10, 30, $1, 'local', 'dev-live-mac', '["jobs","local_fs"]'::jsonb)`,
      [orgA],
    );
    assert.deepEqual(
      localClaim.rows.map((r) => r.idempotency_key),
      ['live-local-job-1'],
      'Matching local device worker with required capability must claim its local job',
    );

    // M4 crash recovery: simulate expired lease on a running job and reclaim by another worker
    await client.query(
      `insert into public.background_jobs
         (organization_id, job_type, idempotency_key, correlation_id, status, attempts, lease_owner, lease_expires_at, execution_target)
       values
         ($1, 'audit.digest', 'live-stale-lease-job', 'corr-m4-crash', 'running', 1, 'crashed-worker', now() - interval '2 minutes', 'cloud')`,
      [orgA],
    );
    const crashReclaim = await client.query<{ idempotency_key: string; attempts: number; lease_owner: string }>(
      `select idempotency_key, attempts, lease_owner from public.tx_claim_background_jobs('recovery-worker', 10, 30, $1, 'cloud', null, '["jobs"]'::jsonb)`,
      [orgA],
    );
    assert.equal(crashReclaim.rows[0]?.idempotency_key, 'live-stale-lease-job');
    assert.equal(Number(crashReclaim.rows[0]?.attempts), 2);
    assert.equal(crashReclaim.rows[0]?.lease_owner, 'recovery-worker');

    // Verify M5 migration 016: ArtCraft Creative Studio profile, RBAC permissions, & starter defaults
    const artOwnerRes = await client.query<{ id: number }>(
      `insert into public.users (uid, email, display_name)
       values ('33333333-3333-4333-8333-333333333333', 'art-owner@live.test', 'ArtCraft Live Owner')
       on conflict (uid) do update set email = excluded.email
       returning id`,
    );
    const artOwnerUserId = Number(artOwnerRes.rows[0].id);
    const artRes = await client.query<{ payload: { organization: { id: number; app_profile: string } } }>(
      `select public.tx_create_organization_with_defaults(
         'Live ArtCraft Studio', 'live-artcraft-studio', 'artcraft', '{}'::jsonb,
         $1, 'art-owner@live.test', '33333333-3333-4333-8333-333333333333', 'corr-m5-1', 'live-m5-evt-1',
         '[{"key":"artcraft.read","scope":"artcraft","description":"read"},{"key":"artcraft.create","scope":"artcraft","description":"create"},{"key":"artcraft.review","scope":"artcraft","description":"review"},{"key":"artcraft.publish","scope":"artcraft","description":"publish"},{"key":"records.read","scope":"core","description":"read"}]'::jsonb
       ) as payload`,
      [artOwnerUserId],
    );
    assert.equal(artRes.rows[0].payload.organization.app_profile, 'artcraft');
    const artOrgId = Number(artRes.rows[0].payload.organization.id);
    const artModRes = await client.query<{ enabled: boolean }>(
      `select enabled from public.tenant_modules where organization_id = $1 and module_key = 'variation.artcraft'`,
      [artOrgId],
    );
    assert.equal(artModRes.rows[0]?.enabled, true);
    const artStarterRes = await client.query<{ status: string; module_key: string }>(
      `select status, module_key from public.tenant_records where organization_id = $1 limit 1`,
      [artOrgId],
    );
    assert.equal(artStarterRes.rows[0]?.module_key, 'variation.artcraft');
    assert.equal(artStarterRes.rows[0]?.status, 'concept');

    const artRolePerms = await client.query<{ role_key: string; perm_key: string }>(
      `select r.key as role_key, p.key as perm_key
         from public.roles r
         join public.role_permissions rp on rp.role_id = r.id
         join public.permissions p on p.id = rp.permission_id
        where r.organization_id = $1
          and p.key like 'artcraft.%'`,
      [artOrgId],
    );
    const byRole = new Map<string, Set<string>>();
    for (const row of artRolePerms.rows) {
      if (!byRole.has(row.role_key)) byRole.set(row.role_key, new Set());
      byRole.get(row.role_key)!.add(row.perm_key);
    }
    assert.equal(byRole.get('owner')?.has('artcraft.publish'), true);
    assert.equal(byRole.get('operator')?.has('artcraft.create'), true);
    assert.equal(byRole.get('operator')?.has('artcraft.review'), true);
    assert.equal(byRole.get('operator')?.has('artcraft.publish') ?? false, false);
    assert.equal(byRole.get('viewer')?.size ?? 0, 0);

    // Regression: forward migration 017 upgrades legacy DBs that recorded an older weaker 004 policy
    await client.query(`
      drop policy if exists org_memberships_tenant_select on public.organization_memberships;
      create policy org_memberships_tenant_select on public.organization_memberships
        for select to authenticated
        using (public.has_tenant_access(organization_id));
    `);
    await client.query('begin');
    await client.query('set local role authenticated');
    await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [multiUid]);
    const legacyVisibleOther = await client.query<{ id: number }>(
      'select id from public.organization_memberships where user_id = $1',
      [viewerUserId],
    );
    assert.equal(
      legacyVisibleOther.rows.length > 0,
      true,
      'Simulated legacy 004 policy should expose peer membership before migration 017 is applied',
    );
    await client.query('commit');

    const m017Sql = await fs.readFile(
      path.join(migrationsDir, '017_tighten_org_memberships_rls_forward.sql'),
      'utf8',
    );
    // Apply twice to verify idempotency
    await client.query(m017Sql);
    await client.query(m017Sql);

    await client.query('begin');
    await client.query('set local role authenticated');
    await client.query(`select set_config('request.jwt.claim.sub', $1, true)`, [multiUid]);
    const post017VisibleOther = await client.query<{ id: number }>(
      'select id from public.organization_memberships where user_id = $1',
      [viewerUserId],
    );
    assert.equal(
      post017VisibleOther.rows.length,
      0,
      'Forward migration 017 must block cross-user membership reads even on legacy DBs',
    );
    const post017Own = await client.query<{ organization_id: number }>(
      'select organization_id from public.organization_memberships order by organization_id asc',
    );
    assert.deepEqual(
      post017Own.rows.map((r) => Number(r.organization_id)),
      [orgA, orgB].sort((a, b) => a - b),
      'Forward migration 017 must preserve access to caller own memberships',
    );
    await client.query('commit');

    // Rolling back 017 alone must not weaken org_memberships_tenant_select
    const m017DownSql = await fs.readFile(
      path.join(migrationsDir, '017_tighten_org_memberships_rls_forward.down.sql'),
      'utf8',
    );
    await client.query(m017DownSql);
    const policyAfter017Down = await client.query<{ qual: string }>(
      `select qual from pg_policies
        where schemaname = 'public'
          and tablename = 'organization_memberships'
          and policyname = 'org_memberships_tenant_select'`,
    );
    assert.match(
      policyAfter017Down.rows[0]?.qual ?? '',
      /auth\.uid\(\)/i,
      '017.down.sql must intentionally keep auth.uid() scoping in place',
    );

    // Test Phase-2 selective down migrations (016 -> 012), verify schema removal, and re-apply 012..016
    const phase2UpFiles = upFiles.filter((f) => /^(012|013|014|015|016)_/.test(f));
    const phase2DownFiles = phase2UpFiles
      .slice()
      .reverse()
      .map((f) => f.replace(/\.sql$/, '.down.sql'));
    for (const downFile of phase2DownFiles) {
      const sql = await fs.readFile(path.join(migrationsDir, downFile), 'utf8');
      await client.query(sql);
    }
    for (const droppedTbl of ['worker_nodes', 'rate_limit_buckets', 'paired_devices', 'sync_conflicts', 'ai_review_items']) {
      const tblCheck = await client.query<{ exists: string | null }>(
        `select to_regclass($1) as exists`,
        [`public.${droppedTbl}`],
      );
      assert.equal(tblCheck.rows[0].exists, null, `${droppedTbl} must be dropped after 012-016 rollback`);
    }
    for (const file of phase2UpFiles) {
      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      await client.query(sql);
    }

    // Test all down migrations in reverse order (017 -> 001), then re-apply all up migrations (001 -> 017)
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
