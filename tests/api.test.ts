import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { createApiApp } from '../src/app-server.ts';
import { requirePermission, resolveTenantContext } from '../src/core/tenancy.ts';
import { attachCorrelationId, type AuthRequest } from '../src/middleware/auth.ts';

async function startServer(app: express.Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test('ForgeCore API health, config, JSON 404, and unauthenticated guards behave safely', async () => {
  const api = await startServer(createApiApp());
  try {
    const healthRes = await fetch(`${api.baseUrl}/api/v1/health`);
    assert.equal(healthRes.status, 200);
    assert.ok(healthRes.headers.get('x-correlation-id'));
    const healthJson = (await healthRes.json()) as {
      service: string;
      backend: string;
      configured: boolean;
    };
    assert.equal(healthJson.service, 'forgecore-platform');
    assert.equal(healthJson.backend, 'supabase');
    assert.equal(typeof healthJson.configured, 'boolean');

    const configRes = await fetch(`${api.baseUrl}/api/v1/auth/config`);
    assert.equal(configRes.status, 200);
    const configJson = (await configRes.json()) as { configured: boolean };
    assert.equal(typeof configJson.configured, 'boolean');

    const notFoundRes = await fetch(`${api.baseUrl}/api/unknown`);
    assert.equal(notFoundRes.status, 404);
    assert.match(notFoundRes.headers.get('content-type') ?? '', /application\/json/i);
    const notFoundJson = (await notFoundRes.json()) as { error: { code: string } };
    assert.equal(notFoundJson.error.code, 'NOT_FOUND');

    const meRes = await fetch(`${api.baseUrl}/api/v1/me`);
    assert.ok([401, 503].includes(meRes.status));
    const meJson = (await meRes.json()) as { error: { code: string } };
    assert.ok(['UNAUTHORIZED', 'SUPABASE_NOT_CONFIGURED'].includes(meJson.error.code));

    const recordsRes = await fetch(`${api.baseUrl}/api/v1/tenants/records`);
    assert.ok([401, 503].includes(recordsRes.status));
    assert.match(recordsRes.headers.get('content-type') ?? '', /application\/json/i);

    const registerRes = await fetch(`${api.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.ok([400, 503].includes(registerRes.status));
    assert.match(registerRes.headers.get('content-type') ?? '', /application\/json/i);
  } finally {
    await api.close();
  }
});

test('Tenancy header and RBAC permission middleware enforce 400, 403, and 200 deterministically', async () => {
  const app = express();
  app.use(express.json());
  app.use(attachCorrelationId);

  app.get(
    '/test-missing-org',
    (req: AuthRequest, _res, next) => {
      req.internalUserId = 1;
      next();
    },
    resolveTenantContext,
    (_req, res) => res.json({ ok: true }),
  );

  app.get(
    '/test-rbac',
    (req: AuthRequest, _res, next) => {
      const perms = req.headers['x-test-perms'] === 'write' ? ['records.read', 'records.write'] : ['records.read'];
      req.tenant = {
        organizationId: 10,
        organizationSlug: 'acme',
        organizationName: 'Acme Corp',
        userId: 1,
        membershipId: 100,
        roleKeys: ['member'],
        permissions: perms,
      };
      next();
    },
    requirePermission('records.write'),
    (_req, res) => res.json({ ok: true }),
  );

  const srv = await startServer(app);
  try {
    const missingHeaderRes = await fetch(`${srv.baseUrl}/test-missing-org`);
    assert.equal(missingHeaderRes.status, 400);
    const missingHeaderJson = (await missingHeaderRes.json()) as { error: { code: string } };
    assert.equal(missingHeaderJson.error.code, 'MISSING_ORGANIZATION_CONTEXT');

    const forbiddenRes = await fetch(`${srv.baseUrl}/test-rbac`, {
      headers: { 'x-test-perms': 'read-only' },
    });
    assert.equal(forbiddenRes.status, 403);
    const forbiddenJson = (await forbiddenRes.json()) as { error: { code: string } };
    assert.equal(forbiddenJson.error.code, 'FORBIDDEN');

    const allowedRes = await fetch(`${srv.baseUrl}/test-rbac`, {
      headers: { 'x-test-perms': 'write' },
    });
    assert.equal(allowedRes.status, 200);
    const allowedJson = (await allowedRes.json()) as { ok: boolean };
    assert.equal(allowedJson.ok, true);
  } finally {
    await srv.close();
  }
});

test('Rate limiter middleware enforces 429 JSON responses and API key hashing is deterministic', async () => {
  const { createRateLimiter } = await import('../src/middleware/rate-limit.ts');
  const { generateTenantApiKey, hashApiKey } = await import('../src/middleware/auth.ts');

  const generated = generateTenantApiKey();
  assert.ok(generated.rawKey.startsWith('fc_live_'));
  assert.equal(generated.prefix, generated.rawKey.slice(0, 16));
  assert.equal(generated.hash, hashApiKey(generated.rawKey));
  assert.match(generated.hash, /^[a-f0-9]{64}$/);

  const app = express();
  app.use(attachCorrelationId);
  app.get(
    '/limited',
    createRateLimiter({ windowMs: 60_000, maxRequests: 2, keyPrefix: 'test-limit' }),
    (_req, res) => res.json({ ok: true }),
  );

  const srv = await startServer(app);
  try {
    const r1 = await fetch(`${srv.baseUrl}/limited`);
    const r2 = await fetch(`${srv.baseUrl}/limited`);
    const r3 = await fetch(`${srv.baseUrl}/limited`);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
    assert.ok(r3.headers.get('retry-after'));
    const body3 = (await r3.json()) as { error: { code: string } };
    assert.equal(body3.error.code, 'RATE_LIMITED');
  } finally {
    await srv.close();
  }
});
