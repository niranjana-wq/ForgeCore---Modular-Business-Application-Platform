import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { createApiApp } from '../src/app-server.ts';
import { loadRuntimeConfig } from '../src/core/config.ts';
import {
  dispatchOutboxForOrganization,
  markWorkerStopped,
  processBackgroundJobsBatchAcrossTenants,
  processOutboxBatchAcrossTenants,
  upsertWorkerHeartbeat,
} from '../src/core/outbox.ts';
import {
  getRecentSpans,
  parseTraceparent,
  resetTelemetryForTest,
} from '../src/core/telemetry.ts';
import { setSupabaseAdminForTest } from '../src/lib/supabase-admin.ts';
import { attachCorrelationId } from '../src/middleware/auth.ts';
import { createRateLimiter } from '../src/middleware/rate-limit.ts';
import { runWorkerCycle } from '../src/worker.ts';
import { InMemorySupabase } from './helpers/mock-supabase.ts';

async function startTestServer(app: ReturnType<typeof createApiApp>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function apiJson<T>(
  baseUrl: string,
  urlPath: string,
  options: {
    method?: string;
    token?: string;
    orgId?: number;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; headers: Headers; data: T }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.orgId) headers['X-Organization-Id'] = String(options.orgId);
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}/api/v1${urlPath}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = (await res.json()) as T;
  return { status: res.status, headers: res.headers, data };
}

async function createOrgWithOwner(baseUrl: string, db: InMemorySupabase, email: string) {
  const user = db.seedUserAndSignIn(email, 'Password1234!', 'M1 Owner');
  const me = await apiJson<{ memberships: { organizationId: number }[] }>(baseUrl, '/me', {
    token: user.token,
  });
  assert.equal(me.status, 200);
  return { user, orgId: me.data.memberships[0].organizationId };
}

test('M1 Concurrency & Multi-Worker: SQL atomic claiming executes jobs & outbox events concurrently with zero duplicates', async () => {
  const db = new InMemorySupabase();
  setSupabaseAdminForTest(db.asSupabaseClient());
  resetTelemetryForTest();

  const app = createApiApp();
  const srv = await startTestServer(app);

  try {
    const { user, orgId } = await createOrgWithOwner(srv.baseUrl, db, 'm1-workers@forgecore.test');

    // Also create a second tenant to verify global batch claiming works multi-tenant fairly
    const org2Res = await apiJson<{ organization: { id: number } }>(srv.baseUrl, '/organizations', {
      method: 'POST',
      token: user.token,
      body: { name: 'Second Worker Tenant', appProfile: 'leadflow' },
    });
    assert.equal(org2Res.status, 201);
    const org2Id = org2Res.data.organization.id;

    // Seed 18 queued background jobs across 2 tenants
    for (let i = 0; i < 18; i += 1) {
      db.tables.background_jobs.push({
        id: `m1-job-${i}`,
        organization_id: i % 2 === 0 ? orgId : org2Id,
        job_type: 'audit.digest',
        idempotency_key: `m1-concurrent-job-${i}`,
        correlation_id: `corr-job-${i}`,
        payload_json: { recipient: `ops-${i}@forgecore.test` },
        status: 'queued',
        attempts: 0,
        max_attempts: 3,
        scheduled_at: new Date(Date.now() - 1000).toISOString(),
        created_at: new Date().toISOString(),
      });
    }

    // Seed 14 pending outbox events across 2 tenants
    for (let i = 0; i < 14; i += 1) {
      db.tables.outbox_events.push({
        id: 1000 + i,
        event_id: `m1-evt-${i}`,
        organization_id: i % 2 === 0 ? orgId : org2Id,
        event_type: 'record.created',
        version: '1.0',
        correlation_id: `corr-evt-${i}`,
        payload_json: { seq: i },
        status: 'pending',
        attempts: 0,
        max_attempts: 5,
        next_attempt_at: new Date(Date.now() - 1000).toISOString(),
        created_at: new Date().toISOString(),
      });
    }

    // Run 3 concurrent workers claiming bounded slices in parallel
    const [jA, jB, jC] = await Promise.all([
      processBackgroundJobsBatchAcrossTenants({ workerId: 'worker-node-a', limit: 6, leaseSeconds: 30 }),
      processBackgroundJobsBatchAcrossTenants({ workerId: 'worker-node-b', limit: 6, leaseSeconds: 30 }),
      processBackgroundJobsBatchAcrossTenants({ workerId: 'worker-node-c', limit: 6, leaseSeconds: 30 }),
    ]);

    assert.equal(jA.completed + jB.completed + jC.completed, 18);
    assert.equal(jA.scanned, 6);
    assert.equal(jB.scanned, 6);
    assert.equal(jC.scanned, 6);

    const completedJobs = db.tables.background_jobs.filter((j) =>
      String(j.id).startsWith('m1-job-'),
    );
    assert.equal(completedJobs.length, 18);
    for (const j of completedJobs) {
      assert.equal(j.status, 'completed');
      assert.equal(j.attempts, 1, `Job ${j.id} executed more than once!`);
    }
    const owners = new Set(completedJobs.map((j) => String(j.lease_owner)));
    assert.equal(owners.size, 3, 'All 3 worker nodes should have claimed distinct job partitions');

    const [oA, oB, oC] = await Promise.all([
      processOutboxBatchAcrossTenants({ workerId: 'worker-node-a', limit: 5, leaseSeconds: 30 }),
      processOutboxBatchAcrossTenants({ workerId: 'worker-node-b', limit: 5, leaseSeconds: 30 }),
      processOutboxBatchAcrossTenants({ workerId: 'worker-node-c', limit: 5, leaseSeconds: 30 }),
    ]);
    assert.equal(oA.completed + oB.completed + oC.completed, 14);
    const completedOutbox = db.tables.outbox_events.filter((e) =>
      String(e.event_id).startsWith('m1-evt-'),
    );
    assert.equal(completedOutbox.every((e) => e.status === 'completed' && Number(e.attempts) === 1), true);
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('M1 Worker Nodes & Metrics: worker_nodes heartbeat, stale detection, queue depth, DLQ, oldest age & latency', async () => {
  const db = new InMemorySupabase();
  setSupabaseAdminForTest(db.asSupabaseClient());
  resetTelemetryForTest();

  const app = createApiApp();
  const srv = await startTestServer(app);

  try {
    const { user, orgId } = await createOrgWithOwner(srv.baseUrl, db, 'm1-metrics@forgecore.test');

    // Register healthy worker cycle and a dead/stale worker node
    await upsertWorkerHeartbeat({
      workerId: 'worker-healthy-1',
      status: 'online',
      pollIntervalMs: 5000,
      leaseSeconds: 30,
      jobsCompletedDelta: 4,
      outboxCompletedDelta: 2,
    });
    await upsertWorkerHeartbeat({
      workerId: 'worker-stale-2',
      status: 'online',
      pollIntervalMs: 5000,
      leaseSeconds: 30,
    });
    const staleNode = db.tables.worker_nodes.find((w) => w.worker_id === 'worker-stale-2')!;
    staleNode.last_heartbeat_at = new Date(Date.now() - 10 * 60_000).toISOString();

    await upsertWorkerHeartbeat({
      workerId: 'worker-drained-3',
      status: 'online',
      pollIntervalMs: 5000,
      leaseSeconds: 30,
    });
    await markWorkerStopped('worker-drained-3');

    // Run a real worker cycle to record latency metrics & counters
    db.tables.background_jobs.push({
      id: 'm1-metric-job-1',
      organization_id: orgId,
      job_type: 'audit.digest',
      idempotency_key: 'm1-metric-job-1',
      correlation_id: 'corr-metric-job-1',
      payload_json: {},
      status: 'queued',
      attempts: 0,
      max_attempts: 3,
      scheduled_at: new Date(Date.now() - 2000).toISOString(),
      created_at: new Date().toISOString(),
    });
    await runWorkerCycle({ workerId: 'worker-healthy-1', leaseSeconds: 30, pollIntervalMs: 5000 });

    // Seed aged pending + dead-letter outbox and jobs for queue-depth and oldest-age checks
    db.tables.outbox_events.push(
      {
        id: 2001,
        event_id: 'm1-pending-old',
        organization_id: orgId,
        event_type: 'record.created',
        correlation_id: 'corr-age-1',
        payload_json: {},
        status: 'pending',
        attempts: 0,
        max_attempts: 5,
        created_at: new Date(Date.now() - 120_000).toISOString(),
      },
      {
        id: 2002,
        event_id: 'm1-dlq-1',
        organization_id: orgId,
        event_type: 'record.created',
        correlation_id: 'corr-dlq-1',
        payload_json: {},
        status: 'dead_letter',
        attempts: 5,
        max_attempts: 5,
        created_at: new Date().toISOString(),
      },
    );
    db.tables.background_jobs.push(
      {
        id: 'm1-queued-old',
        organization_id: orgId,
        job_type: 'audit.digest',
        idempotency_key: 'm1-queued-old',
        correlation_id: 'corr-age-job',
        payload_json: {},
        status: 'queued',
        attempts: 0,
        max_attempts: 3,
        scheduled_at: new Date(Date.now() - 90_000).toISOString(),
        created_at: new Date(Date.now() - 90_000).toISOString(),
      },
      {
        id: 'm1-job-dlq',
        organization_id: orgId,
        job_type: 'audit.digest',
        idempotency_key: 'm1-job-dlq',
        correlation_id: 'corr-dlq-job',
        payload_json: {},
        status: 'dead_letter',
        attempts: 3,
        max_attempts: 3,
        scheduled_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      },
    );

    const metricsRes = await apiJson<{
      queueDepth: {
        outboxPending: number;
        outboxDeadLetter: number;
        jobsQueued: number;
        jobsDeadLetter: number;
      };
      oldestPendingAgeSeconds: { outbox: number; jobs: number };
      workers: {
        onlineCount: number;
        staleCount: number;
        totalRegistered: number;
        nodes: { workerId: string; status: string; stale: boolean; jobsCompleted: number }[];
      };
      latency: {
        apiRequest: { count: number; avgMs: number; p95Ms: number };
        workerJob: { count: number; avgMs: number; p95Ms: number };
      };
    }>(srv.baseUrl, '/metrics');

    assert.equal(metricsRes.status, 200);
    assert.ok(metricsRes.data.queueDepth.outboxPending >= 1);
    assert.equal(metricsRes.data.queueDepth.outboxDeadLetter, 1);
    assert.equal(metricsRes.data.queueDepth.jobsQueued, 1);
    assert.equal(metricsRes.data.queueDepth.jobsDeadLetter, 1);
    assert.ok(metricsRes.data.oldestPendingAgeSeconds.outbox >= 100);
    assert.ok(metricsRes.data.oldestPendingAgeSeconds.jobs >= 80);
    assert.equal(metricsRes.data.workers.onlineCount, 1);
    assert.equal(metricsRes.data.workers.staleCount, 1);
    assert.equal(metricsRes.data.workers.totalRegistered, 3);
    assert.ok(metricsRes.data.latency.workerJob.count >= 1);
    assert.ok(metricsRes.data.latency.apiRequest.count >= 1);

    // Tenant operator worker health endpoint (/api/v1/tenants/workers)
    const workersRes = await apiJson<{
      workers: { onlineCount: number; staleCount: number };
      queueDepth: { outboxDeadLetter: number };
    }>(srv.baseUrl, '/tenants/workers', {
      token: user.token,
      orgId,
    });
    assert.equal(workersRes.status, 200);
    assert.equal(workersRes.data.workers.onlineCount, 1);
    assert.equal(workersRes.data.workers.staleCount, 1);

    // Prometheus format contains queue depth, DLQ, worker health, and latency series
    const promText = await fetch(`${srv.baseUrl}/api/v1/metrics?format=prometheus`).then((r) =>
      r.text(),
    );
    assert.match(promText, /forgecore_outbox_dead_letter_total 1/);
    assert.match(promText, /forgecore_jobs_dead_letter_total 1/);
    assert.match(promText, /forgecore_workers_online 1/);
    assert.match(promText, /forgecore_workers_stale 1/);
    assert.match(promText, /forgecore_worker_job_duration_ms_p95/);
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('M1 Observability: W3C traceparent + correlation_id propagate across API, outbox, jobs, notifications, and OTLP spans', async () => {
  const db = new InMemorySupabase();
  setSupabaseAdminForTest(db.asSupabaseClient());
  resetTelemetryForTest();

  const receivedOtlpPayloads: unknown[] = [];
  const otlpServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      try {
        receivedOtlpPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        // ignore
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"partialSuccess":{}}');
    });
  });
  await new Promise<void>((resolve) => otlpServer.listen(0, '127.0.0.1', () => resolve()));
  const otlpPort = (otlpServer.address() as { port: number }).port;
  process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://127.0.0.1:${otlpPort}/v1/traces`;

  const app = createApiApp();
  const srv = await startTestServer(app);

  try {
    const { user, orgId } = await createOrgWithOwner(srv.baseUrl, db, 'm1-trace@forgecore.test');
    const incomingTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const incomingParentSpanId = '00f067aa0ba902b7';
    const incomingTraceparent = `00-${incomingTraceId}-${incomingParentSpanId}-01`;
    const incomingCorrId = 'corr-trace-e2e-123';

    // Create record with explicit traceparent and correlation id
    const createRes = await apiJson<{ record: { id: number }; correlation_id: string }>(
      srv.baseUrl,
      '/tenants/records',
      {
        method: 'POST',
        token: user.token,
        orgId,
        headers: {
          traceparent: incomingTraceparent,
          'X-Correlation-Id': incomingCorrId,
        },
        body: {
          moduleKey: 'core.records',
          title: 'Traced Record',
          status: 'open',
          dataJson: { assigneeEmail: 'm1-trace@forgecore.test' },
        },
      },
    );
    assert.equal(createRes.status, 201);
    assert.equal(createRes.data.correlation_id, incomingCorrId);
    assert.equal(createRes.headers.get('x-trace-id'), incomingTraceId);

    const parsedRespTrace = parseTraceparent(createRes.headers.get('traceparent'));
    assert.ok(parsedRespTrace);
    assert.equal(parsedRespTrace.traceId, incomingTraceId);
    assert.notEqual(parsedRespTrace.spanId, incomingParentSpanId);

    // Enqueue a delayed background job under the same traceparent, then dispatch worker
    const jobRes = await apiJson<{ job: { id: string; traceId: string } }>(
      srv.baseUrl,
      '/tenants/jobs',
      {
        method: 'POST',
        token: user.token,
        orgId,
        headers: {
          traceparent: incomingTraceparent,
          'X-Correlation-Id': incomingCorrId,
        },
        body: {
          jobType: 'audit.digest',
          payload: { recipient: 'm1-trace@forgecore.test' },
          runImmediately: false,
        },
      },
    );
    assert.equal(jobRes.status, 201);
    assert.equal(jobRes.data.job.traceId, incomingTraceId);

    await runWorkerCycle({ workerId: 'worker-trace-1', leaseSeconds: 30, pollIntervalMs: 5000 });

    // Outbox event + notification + audit log all share traceId & correlationId
    const tracedOutbox = db.tables.outbox_events.filter((e) => e.correlation_id === incomingCorrId);
    assert.ok(tracedOutbox.length >= 1);
    assert.equal(tracedOutbox.every((e) => e.status === 'completed'), true);
    assert.equal(
      tracedOutbox.some((e) => String(e.trace_id) === incomingTraceId),
      true,
    );

    const tracedNotifs = db.tables.notification_records.filter(
      (n) => n.correlation_id === incomingCorrId,
    );
    assert.ok(tracedNotifs.length >= 2);
    assert.equal(
      tracedNotifs.every((n) => String(n.trace_id) === incomingTraceId),
      true,
    );

    // Worker recorded child spans sharing the same incomingTraceId
    const spans = getRecentSpans().filter((s) => s.traceId === incomingTraceId);
    assert.ok(spans.some((s) => s.name === 'worker.outbox.dispatch'));
    assert.ok(spans.some((s) => s.name === 'worker.job.execute'));

    // Give async non-blocking OTLP HTTP exporter a brief tick to flush
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(receivedOtlpPayloads.length >= 1, 'OTLP HTTP exporter should emit worker spans');

    // Audit log query via API also reflects traceId
    const auditRes = await apiJson<{ auditLogs: { correlationId: string; traceId?: string }[] }>(
      srv.baseUrl,
      '/tenants/audit',
      { token: user.token, orgId },
    );
    assert.equal(auditRes.status, 200);
    assert.ok(
      auditRes.data.auditLogs.some((a) => a.correlationId === incomingCorrId),
    );
  } finally {
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    setSupabaseAdminForTest(null);
    await srv.close();
    await new Promise<void>((resolve) => otlpServer.close(() => resolve()));
  }
});

test('M1 Scalability: Keyset cursor pagination on records, audit logs, and notifications preserves order & RBAC', async () => {
  const db = new InMemorySupabase();
  setSupabaseAdminForTest(db.asSupabaseClient());
  resetTelemetryForTest();

  const app = createApiApp();
  const srv = await startTestServer(app);

  try {
    const { user, orgId } = await createOrgWithOwner(srv.baseUrl, db, 'm1-page@forgecore.test');

    // Seed 7 records total (1 starter + 6 created), creating audit logs & notifications too
    for (let i = 1; i <= 6; i += 1) {
      const r = await apiJson<{ record: { id: number } }>(srv.baseUrl, '/tenants/records', {
        method: 'POST',
        token: user.token,
        orgId,
        body: { moduleKey: 'core.records', title: `Page Record ${i}`, status: 'open' },
      });
      assert.equal(r.status, 201);

      const n = await apiJson(srv.baseUrl, '/tenants/notifications', {
        method: 'POST',
        token: user.token,
        orgId,
        body: {
          channel: 'in-app',
          recipient: 'm1-page@forgecore.test',
          subject: `Notice ${i}`,
          body: `Body ${i}`,
        },
      });
      assert.equal(n.status, 201);
    }
    await dispatchOutboxForOrganization({ organizationId: orgId });

    // 1. Traverse all /tenants/records with limit=3 using cursor
    const seenRecordIds: number[] = [];
    let recCursor: string | null = null;
    let recPages = 0;
    do {
      const qs = recCursor ? `?limit=3&cursor=${recCursor}` : '?limit=3';
      const pageRes = await apiJson<{
        records: { id: number }[];
        pagination: { limit: number; nextCursor: string | null; hasMore: boolean };
      }>(srv.baseUrl, `/tenants/records${qs}`, { token: user.token, orgId });
      assert.equal(pageRes.status, 200);
      recPages += 1;
      for (const r of pageRes.data.records) {
        seenRecordIds.push(r.id);
      }
      recCursor = pageRes.data.pagination.hasMore ? pageRes.data.pagination.nextCursor : null;
    } while (recCursor);

    assert.equal(seenRecordIds.length, 7);
    assert.equal(new Set(seenRecordIds).size, 7);
    assert.ok(recPages >= 3);
    for (let i = 1; i < seenRecordIds.length; i += 1) {
      assert.ok(seenRecordIds[i - 1] > seenRecordIds[i], 'Records must be strictly descending by id');
    }

    // 2. Traverse /tenants/audit with limit=2 using cursor
    const allAuditDirect = await apiJson<{ auditLogs: { id: number }[] }>(
      srv.baseUrl,
      '/tenants/audit',
      { token: user.token, orgId },
    );
    const seenAuditIds: number[] = [];
    let auditCursor: string | null = null;
    do {
      const qs = auditCursor ? `?limit=2&cursor=${auditCursor}` : '?limit=2';
      const pageRes = await apiJson<{
        auditLogs: { id: number }[];
        pagination: { nextCursor: string | null; hasMore: boolean };
      }>(srv.baseUrl, `/tenants/audit${qs}`, { token: user.token, orgId });
      assert.equal(pageRes.status, 200);
      seenAuditIds.push(...pageRes.data.auditLogs.map((a) => a.id));
      auditCursor = pageRes.data.pagination.hasMore ? pageRes.data.pagination.nextCursor : null;
    } while (auditCursor);

    assert.deepEqual(seenAuditIds, allAuditDirect.data.auditLogs.map((a) => a.id));

    // 3. Traverse /tenants/notifications with limit=3 using cursor
    const allNotifsDirect = await apiJson<{ notifications: { id: number }[] }>(
      srv.baseUrl,
      '/tenants/notifications?limit=250',
      { token: user.token, orgId },
    );
    const seenNotifIds: number[] = [];
    let notifCursor: string | null = null;
    do {
      const qs = notifCursor ? `?limit=3&cursor=${notifCursor}` : '?limit=3';
      const pageRes = await apiJson<{
        notifications: { id: number }[];
        pagination: { nextCursor: string | null; hasMore: boolean };
      }>(srv.baseUrl, `/tenants/notifications${qs}`, { token: user.token, orgId });
      assert.equal(pageRes.status, 200);
      seenNotifIds.push(...pageRes.data.notifications.map((n) => n.id));
      notifCursor = pageRes.data.pagination.hasMore ? pageRes.data.pagination.nextCursor : null;
    } while (notifCursor);

    assert.deepEqual(seenNotifIds, allNotifsDirect.data.notifications.map((n) => n.id));

    // 4. Invalid cursor rejected with 400 INVALID_CURSOR
    const badCursorRes = await apiJson<{ error: { code: string } }>(
      srv.baseUrl,
      '/tenants/records?cursor=abc',
      { token: user.token, orgId },
    );
    assert.equal(badCursorRes.status, 400);
    assert.equal(badCursorRes.data.error.code, 'INVALID_CURSOR');
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('M1 Scalability: Distributed DB-backed rate limiter shares buckets across instances & sweep flag toggles cleanly', async () => {
  const db = new InMemorySupabase();
  setSupabaseAdminForTest(db.asSupabaseClient());
  const prevUrl = process.env.SUPABASE_URL;
  const prevAnon = process.env.SUPABASE_ANON_KEY;
  const prevRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = 'https://mock.supabase.co';
  process.env.SUPABASE_ANON_KEY = 'mock-anon';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role';

  // Two separate API instances sharing the same backing Postgres RPC
  const app1 = express();
  app1.use(attachCorrelationId);
  app1.get(
    '/ping',
    createRateLimiter({ windowMs: 60_000, maxRequests: 2, keyPrefix: 'shared-api', store: 'database' }),
    (_req, res) => res.json({ instance: 1 }),
  );

  const app2 = express();
  app2.use(attachCorrelationId);
  app2.get(
    '/ping',
    createRateLimiter({ windowMs: 60_000, maxRequests: 2, keyPrefix: 'shared-api', store: 'database' }),
    (_req, res) => res.json({ instance: 2 }),
  );

  const srv1 = await startTestServer(app1 as unknown as ReturnType<typeof createApiApp>);
  const srv2 = await startTestServer(app2 as unknown as ReturnType<typeof createApiApp>);

  try {
    const r1 = await fetch(`${srv1.baseUrl}/ping`);
    const r2 = await fetch(`${srv2.baseUrl}/ping`);
    const r3 = await fetch(`${srv1.baseUrl}/ping`);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429, '3rd request across separate instances must share DB limit bucket');

    // Verify single-instance outbox sweep can be explicitly disabled
    const cfgDisabled = loadRuntimeConfig({ ENABLE_IN_PROCESS_OUTBOX_SWEEP: 'false' });
    assert.equal(cfgDisabled.inProcessOutboxSweepEnabled, false);
    const cfgDefault = loadRuntimeConfig({});
    assert.equal(cfgDefault.inProcessOutboxSweepEnabled, true);
  } finally {
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = prevAnon;
    if (prevRole === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevRole;
    setSupabaseAdminForTest(null);
    await srv1.close();
    await srv2.close();
  }
});

test('M1 Worker Lease Renewal & RBAC Cursor Pagination: heartbeat protects active leases and viewer cursor pagination hides restricted modules cleanly', async () => {
  const db = new InMemorySupabase();
  setSupabaseAdminForTest(db.asSupabaseClient());
  resetTelemetryForTest();

  const app = createApiApp();
  const srv = await startTestServer(app);

  try {
    const { user: owner, orgId } = await createOrgWithOwner(
      srv.baseUrl,
      db,
      'm1-lease-owner@forgecore.test',
    );

    // Enable HRFlow module and create 2 HRFlow records + 4 core records
    await apiJson(srv.baseUrl, '/tenants/modules/variation.hrflow', {
      method: 'PUT',
      token: owner.token,
      orgId,
      body: { enabled: true },
    });
    for (let i = 1; i <= 2; i += 1) {
      await apiJson(srv.baseUrl, '/tenants/records', {
        method: 'POST',
        token: owner.token,
        orgId,
        body: { moduleKey: 'variation.hrflow', title: `Secret Leave ${i}`, status: 'submitted' },
      });
    }
    for (let i = 1; i <= 4; i += 1) {
      await apiJson(srv.baseUrl, '/tenants/records', {
        method: 'POST',
        token: owner.token,
        orgId,
        body: { moduleKey: 'core.records', title: `Public Core ${i}`, status: 'open' },
      });
    }

    // Invite & activate a viewer (has records.read, lacks employees.read)
    const viewer = db.seedUserAndSignIn('m1-lease-viewer@forgecore.test', 'Password1234!', 'Viewer');
    const rolesRes = await apiJson<{ roles: { id: number; key: string }[] }>(
      srv.baseUrl,
      '/tenants/roles',
      { token: owner.token, orgId },
    );
    const viewerRole = rolesRes.data.roles.find((r) => r.key === 'viewer')!;
    const invRes = await apiJson<{ membership: { id: number } }>(
      srv.baseUrl,
      '/tenants/memberships',
      {
        method: 'POST',
        token: owner.token,
        orgId,
        body: { email: 'm1-lease-viewer@forgecore.test', roleId: viewerRole.id },
      },
    );
    await apiJson(srv.baseUrl, `/tenants/memberships/${invRes.data.membership.id}`, {
      method: 'PATCH',
      token: owner.token,
      orgId,
      body: { status: 'active' },
    });

    // Viewer paginates records with limit=2 across core+starter records without seeing HRFlow rows
    const viewerRecords: { title: string; moduleKey: string }[] = [];
    let vCursor: string | null = null;
    do {
      const qs = vCursor ? `?limit=2&cursor=${vCursor}` : '?limit=2';
      const page = await apiJson<{
        records: { id: number; title: string; moduleKey: string }[];
        pagination: { nextCursor: string | null; hasMore: boolean };
      }>(srv.baseUrl, `/tenants/records${qs}`, { token: viewer.token, orgId });
      assert.equal(page.status, 200);
      for (const r of page.data.records) {
        assert.notEqual(r.moduleKey, 'variation.hrflow');
        viewerRecords.push(r);
      }
      vCursor = page.data.pagination.hasMore ? page.data.pagination.nextCursor : null;
    } while (vCursor);
    assert.equal(viewerRecords.length, 5); // 1 starter core record + 4 Public Core records

    // Verify tx_heartbeat_background_job extends active lease and blocks second worker steal
    db.tables.background_jobs.push({
      id: 'm1-active-leased-job',
      organization_id: orgId,
      job_type: 'audit.digest',
      idempotency_key: 'm1-active-leased-job',
      correlation_id: 'corr-hb-1',
      payload_json: {},
      status: 'running',
      attempts: 1,
      max_attempts: 3,
      lease_owner: 'worker-alpha',
      lease_expires_at: new Date(Date.now() + 2000).toISOString(),
      scheduled_at: new Date(Date.now() - 5000).toISOString(),
      created_at: new Date().toISOString(),
    });

    const renewed = await db.rpc('tx_heartbeat_background_job', {
      p_job_id: 'm1-active-leased-job',
      p_worker_id: 'worker-alpha',
      p_lease_seconds: 60,
    });
    assert.equal(renewed.data, true);

    const competingClaim = await processBackgroundJobsBatchAcrossTenants({
      workerId: 'worker-beta',
      limit: 5,
      leaseSeconds: 30,
    });
    assert.equal(competingClaim.scanned, 0, 'Active leased job renewed via heartbeat must not be stolen');

    // Now simulate crashed worker-alpha with expired lease -> worker-beta reclaims cleanly
    const activeRow = db.tables.background_jobs.find((j) => j.id === 'm1-active-leased-job')!;
    activeRow.lease_expires_at = new Date(Date.now() - 5000).toISOString();
    const reclaimedRun = await processBackgroundJobsBatchAcrossTenants({
      workerId: 'worker-beta',
      limit: 5,
      leaseSeconds: 30,
    });
    assert.equal(reclaimedRun.reclaimed, 1);
    assert.equal(reclaimedRun.completed, 1);
    assert.equal(activeRow.lease_owner, 'worker-beta');
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});
