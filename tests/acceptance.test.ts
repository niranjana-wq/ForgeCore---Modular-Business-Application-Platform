import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { ConfigurationError, loadConfig } from '../packages/config/src/index.ts';
import { SessionRevocationStore } from '../packages/auth/src/index.ts';
import {
  assertActiveMembership,
  assertNoUntrustedTenantOverride,
  assertResourceOwnership,
  parseStrictOrganizationId,
  TenantIsolationError,
} from '../packages/tenancy/src/index.ts';
import { PermissionRegistry, PolicyEngine } from '../packages/authorization/src/index.ts';
import { InMemoryAuditStore } from '../packages/audit/src/index.ts';
import { InMemoryOutboxDispatcher } from '../packages/events/src/index.ts';
import { TenantJobQueue } from '../packages/jobs/src/index.ts';
import { InAppNotificationAdapter, NotificationService } from '../packages/notifications/src/index.ts';
import {
  decryptCredential,
  encryptCredential,
  signWebhook,
  verifyWebhookSignature,
} from '../packages/integrations/src/index.ts';
import { InMemoryModuleRegistry, ModuleLifecycleError } from '../packages/module-sdk/src/index.ts';
import {
  HRFLOW_MANIFEST,
  HRFLOW_PERMISSIONS,
  transitionLeaveStatus,
} from '../apps/hrflow/src/index.ts';
import {
  LEADFLOW_MANIFEST,
  LEADFLOW_PERMISSIONS,
  transitionLeadStage,
} from '../apps/leadflow/src/index.ts';
import { createApiApp } from '../src/app-server.ts';

async function walkFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      files.push(...(await walkFiles(full)));
    } else if (/\.(ts|tsx)$/.test(e.name)) {
      files.push(full);
    }
  }
  return files;
}

test('Architecture boundaries: packages do not import apps, and LeadFlow/HRFlow never import each other', async () => {
  const pkgFiles = await walkFiles(path.resolve(process.cwd(), 'packages'));
  for (const file of pkgFiles) {
    const content = await fs.readFile(file, 'utf8');
    assert.equal(/apps\/(leadflow|hrflow)/.test(content), false, `${file} must not import domain apps`);
  }

  const leadflowFiles = await walkFiles(path.resolve(process.cwd(), 'apps/leadflow'));
  for (const file of leadflowFiles) {
    const content = await fs.readFile(file, 'utf8');
    assert.equal(/hrflow/.test(content), false, `${file} must not depend on HRFlow`);
  }

  const hrflowFiles = await walkFiles(path.resolve(process.cwd(), 'apps/hrflow'));
  for (const file of hrflowFiles) {
    const content = await fs.readFile(file, 'utf8');
    assert.equal(/leadflow/.test(content), false, `${file} must not depend on LeadFlow`);
  }
});

test('Acceptance: Two unrelated domain apps (LeadFlow and HRFlow) consume ForgeCore independently', () => {
  const registry = new PermissionRegistry();
  registry.registerMany(LEADFLOW_PERMISSIONS);
  registry.registerMany(HRFLOW_PERMISSIONS);
  assert.ok(registry.has('leads.assign'));
  assert.ok(registry.has('leave.approve'));

  const lead = transitionLeadStage(
    {
      id: 'L-1',
      organizationId: 10,
      title: 'HVAC Retrofit',
      stage: 'new',
      serviceType: 'HVAC Install',
      estimatedValue: 15000,
      source: 'Website',
    },
    'qualified',
  );
  assert.equal(lead.stage, 'qualified');

  const leave = transitionLeaveStatus(
    {
      id: 'HR-1',
      organizationId: 20,
      employeeName: 'Priya',
      department: 'Engineering',
      requestType: 'Annual Leave',
      effectiveDate: '2026-12-20',
      status: 'submitted',
    },
    'manager_review',
  );
  assert.equal(leave.status, 'manager_review');
});

test('Acceptance: Module lifecycle preserves data on disable and requires confirmation on uninstall', () => {
  const modules = new InMemoryModuleRegistry();
  modules.registerManifest(LEADFLOW_MANIFEST);
  modules.registerManifest(HRFLOW_MANIFEST);

  const enabled = modules.enable(1, LEADFLOW_MANIFEST.id);
  assert.equal(enabled.state, 'enabled');

  const disabled = modules.disable(1, LEADFLOW_MANIFEST.id);
  assert.equal(disabled.state, 'disabled');
  assert.equal(disabled.dataPreserved, true);

  assert.throws(
    () => modules.uninstall(1, LEADFLOW_MANIFEST.id),
    (err: unknown) => err instanceof ModuleLifecycleError && err.code === 'CONFIRMATION_REQUIRED',
  );

  const uninstalled = modules.uninstall(1, LEADFLOW_MANIFEST.id, { confirmDestructive: true });
  assert.equal(uninstalled.state, 'uninstalled');
});

test('Acceptance: Cross-tenant access, untrusted overrides, suspended/revoked users, and invalid org context are rejected', () => {
  assert.equal(parseStrictOrganizationId(undefined), null);
  assert.equal(parseStrictOrganizationId('0'), null);
  assert.equal(parseStrictOrganizationId('-1'), null);
  assert.equal(parseStrictOrganizationId('42'), 42);

  assert.throws(
    () => assertActiveMembership('suspended'),
    (err: unknown) => err instanceof TenantIsolationError && err.code === 'MEMBERSHIP_INACTIVE',
  );
  assert.throws(
    () => assertActiveMembership('revoked'),
    (err: unknown) => err instanceof TenantIsolationError && err.code === 'MEMBERSHIP_INACTIVE',
  );
  assert.throws(
    () => assertResourceOwnership(2, 1, 'lead'),
    (err: unknown) => err instanceof TenantIsolationError && err.code === 'TENANT_ACCESS_DENIED',
  );
  assert.throws(
    () => assertNoUntrustedTenantOverride(1, 2),
    (err: unknown) =>
      err instanceof TenantIsolationError && err.code === 'TENANT_CONTEXT_OVERRIDE_FORBIDDEN',
  );

  const policyEngine = new PolicyEngine();
  assert.equal(
    policyEngine.evaluate('leads.assign', {
      organizationId: 1,
      userId: 5,
      roleKeys: ['estimator'],
      permissions: ['leads.assign'],
      resource: { organizationId: 2 },
    }),
    false,
  );
});

test('Acceptance: Failed jobs retry safely with tenant isolation, and duplicate events are processed once', async () => {
  const queue = new TenantJobQueue();
  let calls = 0;
  queue.registerHandler('sync.crm', async () => {
    calls += 1;
    if (calls === 1) throw new Error('Transient upstream 503');
  });

  const job = queue.enqueue({
    organizationId: 100,
    jobType: 'sync.crm',
    correlationId: 'corr-1',
    payload: { leadId: 1 },
    maxAttempts: 3,
  });

  // Tenant 200 cannot claim Tenant 100's job
  assert.equal(queue.claimNext(200, 'worker-b'), null);

  const firstRun = await queue.processNext(100, 'worker-a');
  assert.equal(firstRun?.status, 'failed');
  assert.equal(firstRun?.attempts, 1);

  const secondRun = await queue.processNext(100, 'worker-a', Date.now() + 60_000);
  assert.equal(secondRun?.status, 'completed');
  assert.equal(secondRun?.attempts, 2);

  // Duplicate event delivery is processed once
  const outbox = new InMemoryOutboxDispatcher();
  let handledCount = 0;
  outbox.registerConsumer('lead.notifier', async () => {
    handledCount += 1;
  });
  const ev = outbox.enqueue({
    organizationId: 100,
    eventType: 'leadflow.lead.assigned',
    correlationId: 'corr-2',
    payload: { leadId: 'L-1' },
  });
  const envelope = {
    eventId: ev.eventId,
    eventType: ev.eventType,
    eventVersion: ev.version,
    occurredAt: ev.createdAt,
    organizationId: ev.organizationId,
    correlationId: ev.correlationId,
    payload: ev.payload,
  };
  const d1 = await outbox.deliverIdempotently('lead.notifier', envelope);
  const d2 = await outbox.deliverIdempotently('lead.notifier', envelope);
  assert.equal(d1.delivered, true);
  assert.equal(d2.duplicate, true);
  assert.equal(handledCount, 1);
  assert.equal(job.id.length > 0, true);
});

test('Acceptance: Audit records redact secrets and cannot be modified by ordinary users (plus SQL trigger check)', async () => {
  const audit = new InMemoryAuditStore();
  await audit.record({
    organizationId: 7,
    actorUserId: 1,
    actorEmail: 'admin@acme.com',
    action: 'integration.configured',
    resourceType: 'integration',
    resourceId: 'int-1',
    correlationId: 'corr-audit',
    metadata: { apiKey: 'secret-123', endpoint: 'https://hooks.example.com' },
  });
  const { items } = audit.queryByOrganization(7);
  assert.equal(items.length, 1);
  assert.equal(items[0].metadata.apiKey, '[REDACTED]');

  const rlsSql = await fs.readFile(
    path.resolve(process.cwd(), 'supabase/migrations/004_rls_and_audit_immutability.sql'),
    'utf8',
  );
  assert.match(rlsSql, /prevent_audit_log_mutation/);
  assert.match(rlsSql, /before update or delete on public\.audit_logs/);
});

test('Config validation, session revocation, credential encryption, webhook HMAC, and notifications', async () => {
  assert.throws(
    () => loadConfig({ NODE_ENV: 'production', SUPABASE_URL: 'https://your-project-ref.supabase.co' }),
    (err: unknown) => err instanceof ConfigurationError,
  );

  const sessions = new SessionRevocationStore();
  sessions.revoke('jwt-abc');
  assert.equal(sessions.isRevoked('jwt-abc'), true);
  assert.equal(sessions.isRevoked('jwt-xyz'), false);

  const cipher = encryptCredential('sk_live_secret_token', '0123456789abcdef0123456789abcdef');
  assert.notEqual(cipher, 'sk_live_secret_token');
  assert.equal(
    decryptCredential(cipher, '0123456789abcdef0123456789abcdef'),
    'sk_live_secret_token',
  );

  const sig = signWebhook('{"ok":true}', 'whsec_test');
  assert.equal(verifyWebhookSignature('{"ok":true}', sig, 'whsec_test'), true);
  assert.equal(verifyWebhookSignature('{"ok":false}', sig, 'whsec_test'), false);

  const notifications = new NotificationService();
  notifications.registerAdapter(new InAppNotificationAdapter());
  notifications.unsubscribe(1, 'user@acme.com', 'in-app');
  const res = await notifications.dispatch({
    organizationId: 1,
    channel: 'in-app',
    recipient: 'user@acme.com',
    subject: 'Test',
    body: 'Body',
    correlationId: 'corr-notif',
  });
  assert.match(res.detail, /unsubscribed/i);
});

test('API exposes OpenAPI 3.1 spec, liveness, and startup probes', async () => {
  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    const liveRes = await fetch(`http://127.0.0.1:${port}/api/v1/health/live`);
    assert.equal(liveRes.status, 200);
    const startupRes = await fetch(`http://127.0.0.1:${port}/api/v1/health/startup`);
    assert.equal(startupRes.status, 200);
    const openapiRes = await fetch(`http://127.0.0.1:${port}/api/v1/openapi.json`);
    assert.equal(openapiRes.status, 200);
    const spec = (await openapiRes.json()) as { openapi: string; paths: Record<string, unknown> };
    assert.equal(spec.openapi, '3.1.0');
    assert.ok(spec.paths['/tenants/records']);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});
