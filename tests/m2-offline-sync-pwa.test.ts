import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createApiApp } from '../src/app-server.ts';
import { setSupabaseAdminForTest } from '../src/lib/supabase-admin.ts';
import {
  _resetOfflineStoreForTest,
  getOrCreateLocalDeviceId,
  listOfflineMutations,
  loadTenantSnapshot,
  queueOfflineMutation,
  removeOfflineMutation,
  saveTenantSnapshot,
} from '../src/lib/offline-store.ts';
import { InMemorySupabase } from './helpers/mock-supabase.ts';

async function startTestServer(db: InMemorySupabase) {
  setSupabaseAdminForTest(db.asSupabaseClient());
  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve) => {
        setSupabaseAdminForTest(null);
        server.close(() => resolve());
      }),
  };
}

test('M2: Migration 013 + PWA manifest & icons exist cleanly on disk', async () => {
  const m13Up = await fs.readFile(
    path.resolve(process.cwd(), 'supabase/migrations/013_m2_devices_sync_and_conflicts.sql'),
    'utf8',
  );
  const m13Down = await fs.readFile(
    path.resolve(process.cwd(), 'supabase/migrations/013_m2_devices_sync_and_conflicts.down.sql'),
    'utf8',
  );
  assert.match(m13Up, /paired_devices/i);
  assert.match(m13Up, /sync_conflicts/i);
  assert.match(m13Up, /p_expected_version/i);
  assert.match(m13Down, /drop table if exists public\.sync_conflicts/i);
  assert.match(m13Down, /drop table if exists public\.paired_devices/i);

  const liveTestSource = await fs.readFile(path.resolve(process.cwd(), 'tests/db.live.test.ts'), 'utf8');
  assert.doesNotMatch(
    liveTestSource,
    /row_to_json\s*\(\s*public\.tx_(create|update)_tenant_record\b/i,
    'tx_create_tenant_record and tx_update_tenant_record already return jsonb; wrapping in row_to_json() fails in PostgreSQL 16',
  );

  for (const icon of [
    'public/icon.svg',
    'public/pwa-192x192.png',
    'public/pwa-512x512.png',
    'public/pwa-maskable-512x512.png',
    'public/apple-touch-icon.png',
  ]) {
    const stat = await fs.stat(path.resolve(process.cwd(), icon));
    assert.ok(stat.size > 100, `Expected ${icon} to be non-empty`);
  }
});

test('M2: IndexedDB offline store fallback manages snapshots and queued mutations cleanly', async () => {
  _resetOfflineStoreForTest();
  const deviceId = getOrCreateLocalDeviceId();
  assert.match(deviceId, /^dev-/);

  await saveTenantSnapshot({
    organizationId: 101,
    lastSyncedAt: '2026-12-16T01:00:00Z',
    modules: [],
    records: [
      {
        id: 1,
        organizationId: 101,
        moduleKey: 'core.records',
        title: 'Cached Record',
        status: 'open',
        version: 1,
        dataJson: {},
        createdByUid: 'u1',
        createdAt: '2026-12-16T01:00:00Z',
        updatedAt: '2026-12-16T01:00:00Z',
      },
    ],
  });

  const snap = await loadTenantSnapshot(101);
  assert.equal(snap?.records.length, 1);
  assert.equal(snap?.records[0].title, 'Cached Record');

  await queueOfflineMutation({
    clientMutationId: 'mut-offline-1',
    organizationId: 101,
    operation: 'create',
    moduleKey: 'core.records',
    title: 'Queued While Offline',
    status: 'open',
    createdAt: '2026-12-16T01:05:00Z',
  });
  const queued = await listOfflineMutations(101);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].title, 'Queued While Offline');

  await removeOfflineMutation('mut-offline-1');
  assert.equal((await listOfflineMutations(101)).length, 0);
});

test('M2: Multi-device pairing lifecycle, revoked device sync blocking, delta pull, idempotent push, and conflict resolution', async () => {
  const db = new InMemorySupabase();
  const owner = db.seedUserAndSignIn('owner-m2@forge.dev', 'Password1234!', 'M2 Owner');
  const { baseUrl, close } = await startTestServer(db);

  try {
    // 1. Create LeadFlow org
    const orgRes = await fetch(`${baseUrl}/api/v1/organizations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'M2 Sync Field Ops', appProfile: 'leadflow' }),
    });
    assert.equal(orgRes.status, 201);
    const orgId = Number(((await orgRes.json()) as { organization: { id: number } }).organization.id);

    const hdrs = {
      Authorization: `Bearer ${owner.token}`,
      'X-Organization-Id': String(orgId),
      'Content-Type': 'application/json',
    };

    // 2. Pair a mobile companion device: pair-code -> claim -> heartbeat -> list
    const pairCodeRes = await fetch(`${baseUrl}/api/v1/tenants/devices/pair-code`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ platform: 'mobile', deviceName: 'Field Pixel 9', capabilities: { ocr: true } }),
    });
    assert.equal(pairCodeRes.status, 201);
    const pairBody = (await pairCodeRes.json()) as { pairingCode: string };
    assert.match(pairBody.pairingCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    const claimRes = await fetch(`${baseUrl}/api/v1/tenants/devices/claim`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        pairingCode: pairBody.pairingCode,
        deviceId: 'dev-pixel-9',
        platform: 'mobile',
        deviceName: 'Field Pixel 9',
      }),
    });
    assert.equal(claimRes.status, 200);
    const claimBody = (await claimRes.json()) as { device: { deviceId: string; status: string } };
    assert.equal(claimBody.device.deviceId, 'dev-pixel-9');
    assert.equal(claimBody.device.status, 'paired');

    const hbRes = await fetch(`${baseUrl}/api/v1/tenants/devices/dev-pixel-9/heartbeat`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ capabilities: { ocr: true, offlineStore: true } }),
    });
    assert.equal(hbRes.status, 200);

    // 3. Push offline create mutation with idempotency replay
    const pushCreateRes = await fetch(`${baseUrl}/api/v1/tenants/sync/push`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        deviceId: 'dev-pixel-9',
        mutations: [
          {
            clientMutationId: 'mut-create-lead-1',
            operation: 'create',
            moduleKey: 'variation.leadflow',
            title: 'Offline Boiler Lead',
            status: 'new',
            dataJson: { company: 'Northside Bakery' },
          },
        ],
      }),
    });
    assert.equal(pushCreateRes.status, 200);
    const pushCreateBody = (await pushCreateRes.json()) as {
      applied: { record: { id: number; version: number; title: string }; replayed?: boolean }[];
      conflicts: unknown[];
      errors: unknown[];
    };
    assert.equal(pushCreateBody.applied.length, 1);
    assert.equal(pushCreateBody.conflicts.length, 0);
    assert.equal(pushCreateBody.errors.length, 0);
    const leadId = pushCreateBody.applied[0].record.id;
    assert.equal(pushCreateBody.applied[0].record.version, 1);

    // Replay same clientMutationId -> idempotent replay without duplicate row
    const replayRes = await fetch(`${baseUrl}/api/v1/tenants/sync/push`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        deviceId: 'dev-pixel-9',
        mutations: [
          {
            clientMutationId: 'mut-create-lead-1',
            operation: 'create',
            moduleKey: 'variation.leadflow',
            title: 'Offline Boiler Lead',
            status: 'new',
          },
        ],
      }),
    });
    assert.equal(replayRes.status, 200);
    const replayBody = (await replayRes.json()) as {
      applied: { replayed?: boolean; record: { id: number } }[];
    };
    assert.equal(replayBody.applied[0].replayed, true);
    assert.equal(replayBody.applied[0].record.id, leadId);

    // 4. Server-side PATCH advances version from 1 -> 2, and stale expectedVersion on PATCH returns 409
    const serverPatch = await fetch(`${baseUrl}/api/v1/tenants/records/${leadId}`, {
      method: 'PATCH',
      headers: hdrs,
      body: JSON.stringify({ status: 'qualified', title: 'Server Qualified Title', expectedVersion: 1 }),
    });
    assert.equal(serverPatch.status, 200);
    const serverPatchBody = (await serverPatch.json()) as { record: { version: number } };
    assert.equal(serverPatchBody.record.version, 2);

    const stalePatch = await fetch(`${baseUrl}/api/v1/tenants/records/${leadId}`, {
      method: 'PATCH',
      headers: hdrs,
      body: JSON.stringify({ title: 'Should Conflict', expectedVersion: 1 }),
    });
    assert.equal(stalePatch.status, 409);
    const staleErr = (await stalePatch.json()) as { error: { code: string } };
    assert.equal(staleErr.error.code, 'VERSION_CONFLICT');

    // 5. Offline device pushes stale update (expectedVersion: 1) -> creates sync_conflicts entry
    const conflictPush = await fetch(`${baseUrl}/api/v1/tenants/sync/push`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        deviceId: 'dev-pixel-9',
        mutations: [
          {
            clientMutationId: 'mut-stale-update-1',
            operation: 'update',
            recordId: leadId,
            title: 'Offline Field Edited Title',
            status: 'qualified',
            expectedVersion: 1,
          },
        ],
      }),
    });
    assert.equal(conflictPush.status, 200);
    const conflictPushBody = (await conflictPush.json()) as {
      conflicts: { id: number; baseVersion: number; serverVersion: number; status: string }[];
    };
    assert.equal(conflictPushBody.conflicts.length, 1);
    const conflictId = conflictPushBody.conflicts[0].id;
    assert.equal(conflictPushBody.conflicts[0].baseVersion, 1);
    assert.equal(conflictPushBody.conflicts[0].serverVersion, 2);

    const listConflictsRes = await fetch(`${baseUrl}/api/v1/tenants/sync/conflicts`, { headers: hdrs });
    assert.equal(listConflictsRes.status, 200);
    const listConflictsBody = (await listConflictsRes.json()) as { conflicts: { id: number }[] };
    assert.equal(listConflictsBody.conflicts.length, 1);

    // 6. Resolve conflict via merge strategy -> version increments to 3 & mergedTitle persisted
    const resolveRes = await fetch(`${baseUrl}/api/v1/tenants/sync/conflicts/${conflictId}/resolve`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ resolution: 'merge', mergedTitle: 'Merged Field + Server Title' }),
    });
    assert.equal(resolveRes.status, 200);
    const resolveBody = (await resolveRes.json()) as {
      conflict: { status: string };
      record: { title: string; version: number };
    };
    assert.equal(resolveBody.conflict.status, 'merged');
    assert.equal(resolveBody.record.title, 'Merged Field + Server Title');
    assert.equal(resolveBody.record.version, 3);

    // 7. Delta sync/pull returns records + modules + openConflictsCount = 0
    const pullRes = await fetch(`${baseUrl}/api/v1/tenants/sync/pull`, { headers: hdrs });
    assert.equal(pullRes.status, 200);
    const pullBody = (await pullRes.json()) as {
      records: { id: number; title: string; version: number }[];
      openConflictsCount: number;
    };
    assert.equal(pullBody.openConflictsCount, 0);
    assert.ok(pullBody.records.some((r) => r.id === leadId && r.title === 'Merged Field + Server Title'));

    // 8. Revoking device blocks subsequent sync pushes with 403 DEVICE_REVOKED
    const revokeRes = await fetch(`${baseUrl}/api/v1/tenants/devices/dev-pixel-9`, {
      method: 'DELETE',
      headers: hdrs,
    });
    assert.equal(revokeRes.status, 200);

    const blockedPush = await fetch(`${baseUrl}/api/v1/tenants/sync/push`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        deviceId: 'dev-pixel-9',
        mutations: [{ clientMutationId: 'mut-after-revoke', operation: 'create', title: 'Blocked' }],
      }),
    });
    assert.equal(blockedPush.status, 403);
    const blockedBody = (await blockedPush.json()) as { error: { code: string } };
    assert.equal(blockedBody.error.code, 'DEVICE_REVOKED');
  } finally {
    await close();
  }
});

test('M2/M3: Missing migration tables (PGRST205 schema cache) degrade gracefully without 500s', async () => {
  const db = new InMemorySupabase();
  const user = db.seedUserAndSignIn('migrate-check@forge.dev', 'Password1234!', 'Check User');
  const rawClient = db.asSupabaseClient();
  const wrappedClient = new Proxy(rawClient, {
    get(target, prop, receiver) {
      if (prop === 'from') {
        return (table: string) => {
          if (table === 'paired_devices' || table === 'sync_conflicts' || table === 'ai_review_items') {
            const schemaErr = {
              code: 'PGRST205',
              message: `Could not find the table 'public.${table}' in the schema cache`,
            };
            const errResult = Promise.resolve({ data: null, error: schemaErr, count: null });
            const builder = {
              select: () => builder,
              insert: () => builder,
              update: () => builder,
              delete: () => builder,
              eq: () => builder,
              order: () => builder,
              limit: () => builder,
              maybeSingle: () => errResult,
              single: () => errResult,
              then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
                errResult.then(onFulfilled, onRejected),
            };
            return builder;
          }
          return target.from(table);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  setSupabaseAdminForTest(wrappedClient);
  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const meRes = await fetch(`${baseUrl}/api/v1/me`, {
      headers: { Authorization: `Bearer ${user.token}` },
    });
    assert.equal(meRes.status, 200);
    const meBody = (await meRes.json()) as { memberships: { organizationId: number }[] };
    const orgId = meBody.memberships[0].organizationId;
    const hdrs = {
      Authorization: `Bearer ${user.token}`,
      'X-Organization-Id': String(orgId),
      'Content-Type': 'application/json',
    };

    const devRes = await fetch(`${baseUrl}/api/v1/tenants/devices`, { headers: hdrs });
    assert.equal(devRes.status, 200);
    const devBody = (await devRes.json()) as { devices: unknown[]; migrationRequired?: boolean };
    assert.deepEqual(devBody.devices, []);
    assert.equal(devBody.migrationRequired, true);

    const confRes = await fetch(`${baseUrl}/api/v1/tenants/sync/conflicts`, { headers: hdrs });
    assert.equal(confRes.status, 200);
    const confBody = (await confRes.json()) as { conflicts: unknown[]; migrationRequired?: boolean };
    assert.deepEqual(confBody.conflicts, []);
    assert.equal(confBody.migrationRequired, true);

    const aiRes = await fetch(`${baseUrl}/api/v1/tenants/ai/reviews`, { headers: hdrs });
    assert.equal(aiRes.status, 200);
    const aiBody = (await aiRes.json()) as { reviewItems: unknown[]; migrationRequired?: boolean };
    assert.deepEqual(aiBody.reviewItems, []);
    assert.equal(aiBody.migrationRequired, true);

    const pairWriteRes = await fetch(`${baseUrl}/api/v1/tenants/devices/pair-code`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ platform: 'mobile', deviceName: 'Field Tablet' }),
    });
    assert.equal(pairWriteRes.status, 503);
    const pairErr = (await pairWriteRes.json()) as { error: { code: string } };
    assert.equal(pairErr.error.code, 'MIGRATION_REQUIRED');
  } finally {
    setSupabaseAdminForTest(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
