import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { createApiApp } from '../src/app-server.ts';
import { attachCorrelationId, hashApiKey, requireAuth } from '../src/middleware/auth.ts';
import { setSupabaseAdminForTest } from '../src/lib/supabase-admin.ts';
import { InMemorySupabase } from './helpers/mock-supabase.ts';
import { signWebhook, verifyWebhookSignature } from '../packages/integrations/src/index.ts';
import { NotificationService, InAppNotificationAdapter } from '../packages/notifications/src/index.ts';
import { LEADFLOW_MANIFEST } from '../apps/leadflow/src/index.ts';
import { HRFLOW_MANIFEST } from '../apps/hrflow/src/index.ts';

test('Security: SUPABASE_SERVICE_ROLE_KEY and supabase-admin are never accessed in frontend client code', async () => {
  const frontendDirs = ['src/views', 'src/packages', 'src/lib/supabase.ts', 'src/App.tsx', 'src/main.tsx'];
  const forbidden = /(process\.env\.SUPABASE_SERVICE_ROLE_KEY|import\.meta\.env\.[A-Z0-9_]*SERVICE_ROLE|VITE_SUPABASE_SERVICE_ROLE_KEY|supabase-admin)/;

  for (const target of frontendDirs) {
    const full = path.resolve(process.cwd(), target);
    const stat = await fs.stat(full);
    if (stat.isFile()) {
      const text = await fs.readFile(full, 'utf8');
      assert.equal(forbidden.test(text), false, `${target} must never access service role key or supabase-admin`);
    } else {
      const entries = await fs.readdir(full, { recursive: true, withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile()) continue;
        const p = path.join(e.parentPath, e.name);
        const text = await fs.readFile(p, 'utf8');
        assert.equal(forbidden.test(text), false, `${p} must never access service role key or supabase-admin`);
      }
    }
  }
});

test('Security: Helmet headers and CORS policy are enforced on API responses', async () => {
  const prevCors = process.env.CORS_ALLOWED_ORIGINS;
  process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3000';
  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/health/live`, {
      headers: { Origin: 'http://localhost:3000' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:3000');

    const blockedRes = await fetch(`http://127.0.0.1:${port}/api/v1/health/live`, {
      headers: { Origin: 'https://evil-attacker.example' },
    });
    assert.equal(blockedRes.status, 403);
    const body = (await blockedRes.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'CORS_FORBIDDEN');
  } finally {
    if (prevCors === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = prevCors;
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test('Auth: Session revocation blocks previously valid token with 401 TOKEN_REVOKED', async () => {
  const app = express();
  app.use(attachCorrelationId);
  app.get('/protected', requireAuth, (_req, res) => res.json({ ok: true }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  const token = 'test-session-token-12345';
  const mockDb = new InMemorySupabase();
  mockDb.tables.revoked_sessions.push({
    id: 1,
    token_hash: hashApiKey(token),
    user_uid: 'user-revoked-1',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  setSupabaseAdminForTest(mockDb.asSupabaseClient());

  try {
    const res = await fetch(`http://127.0.0.1:${port}/protected`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 401);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'TOKEN_REVOKED');
  } finally {
    setSupabaseAdminForTest(null);
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test('Integrations & Notifications: Live HTTP webhook signing/verification and notification delivery', async () => {
  let receivedSig = '';
  let receivedBody = '';
  const receiver = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedBody = Buffer.concat(chunks).toString('utf8');
      receivedSig = String(req.headers['x-forgecore-signature'] ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accepted: true }));
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
  const { port } = receiver.address() as AddressInfo;

  try {
    const secret = 'whsec_live_journey_test';
    const payload = JSON.stringify({ eventType: 'leadflow.lead.assigned', leadId: 'L-99' });
    const signature = signWebhook(payload, secret);

    const res = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ForgeCore-Signature': signature,
      },
      body: payload,
    });
    assert.equal(res.status, 200);
    assert.equal(verifyWebhookSignature(receivedBody, receivedSig, secret), true);

    const notifications = new NotificationService();
    notifications.registerAdapter(new InAppNotificationAdapter());
    notifications.registerTemplate('lead.assigned', (vars) => ({
      subject: `Lead ${String(vars.title)}`,
      body: `Assigned to ${String(vars.owner)}`,
    }));
    const rendered = notifications.renderTemplate('lead.assigned', { title: 'Oakridge', owner: 'alex@acme.com' });
    const delivery = await notifications.dispatch({
      organizationId: 1,
      channel: 'in-app',
      recipient: 'alex@acme.com',
      subject: rendered.subject,
      body: rendered.body,
      correlationId: 'corr-j1',
    });
    assert.equal(delivery.status, 'delivered');
  } finally {
    receiver.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => receiver.close((e) => (e ? reject(e) : resolve())));
  }
});

test('Modules: LeadFlow and HRFlow manifests declare distinct permissions and routes', () => {
  assert.notEqual(LEADFLOW_MANIFEST.id, HRFLOW_MANIFEST.id);
  assert.equal(
    LEADFLOW_MANIFEST.permissions.some((p) => HRFLOW_MANIFEST.permissions.includes(p)),
    false,
  );
});
