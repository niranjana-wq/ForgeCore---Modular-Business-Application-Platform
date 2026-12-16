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
  app.set('trust proxy', 1);
  app.use(attachCorrelationId);
  app.get(
    '/limited',
    createRateLimiter({ windowMs: 60_000, maxRequests: 2, keyPrefix: 'test-limit', maxBuckets: 3 }),
    (_req, res) => res.json({ ok: true }),
  );

  const srv = await startServer(app);
  try {
    const r1 = await fetch(`${srv.baseUrl}/limited`, {
      headers: { 'X-Organization-Id': '101' },
    });
    const r2 = await fetch(`${srv.baseUrl}/limited`, {
      headers: { 'X-Organization-Id': '202' },
    });
    const r3 = await fetch(`${srv.baseUrl}/limited`, {
      headers: { 'X-Organization-Id': '303' },
    });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
    assert.ok(r3.headers.get('retry-after'));
    const body3 = (await r3.json()) as { error: { code: string } };
    assert.equal(body3.error.code, 'RATE_LIMITED');

    // Spoofing a leftmost X-Forwarded-For value does not bypass the trusted rightmost hop
    const spoofA = await fetch(`${srv.baseUrl}/limited`, {
      headers: { 'X-Forwarded-For': '198.51.100.1, 203.0.113.1' },
    });
    const spoofB = await fetch(`${srv.baseUrl}/limited`, {
      headers: { 'X-Forwarded-For': '198.51.100.2, 203.0.113.1' },
    });
    const spoofC = await fetch(`${srv.baseUrl}/limited`, {
      headers: { 'X-Forwarded-For': '198.51.100.3, 203.0.113.1' },
    });
    assert.equal(spoofA.status, 200);
    assert.equal(spoofB.status, 200);
    assert.equal(spoofC.status, 429);

    // Evicts oldest bucket when unique client IPs exceed maxBuckets (3)
    for (const ip of ['203.0.113.2', '203.0.113.3']) {
      await fetch(`${srv.baseUrl}/limited`, { headers: { 'X-Forwarded-For': ip } });
    }
    const rEvicted = await fetch(`${srv.baseUrl}/limited`);
    assert.equal(rEvicted.status, 200);
  } finally {
    await srv.close();
  }
});

test('Health probes (/live, /startup), OpenAPI 3.1 spec, and strict CORS policy work cleanly', async () => {
  const prevOrigins = process.env.CORS_ALLOWED_ORIGINS;
  const prevAppUrl = process.env.APP_URL;
  process.env.CORS_ALLOWED_ORIGINS = 'https://app.forgecore.example/';
  process.env.APP_URL = 'https://ais-dev-test.asia-east1.run.app';
  const api = await startServer(createApiApp());
  try {
    const liveRes = await fetch(`${api.baseUrl}/api/v1/health/live`);
    assert.equal(liveRes.status, 200);
    const liveJson = (await liveRes.json()) as { status: string };
    assert.equal(liveJson.status, 'alive');

    const startupRes = await fetch(`${api.baseUrl}/api/v1/health/startup`);
    assert.equal(startupRes.status, 200);
    const startupJson = (await startupRes.json()) as { status: string };
    assert.equal(startupJson.status, 'started');

    const openapiRes = await fetch(`${api.baseUrl}/api/v1/openapi.json`);
    assert.equal(openapiRes.status, 200);
    const spec = (await openapiRes.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    assert.equal(spec.openapi, '3.1.0');
    assert.ok(spec.paths['/tenants/jobs']);
    assert.ok(spec.paths['/tenants/integrations/{integrationId}/rotate-secret']);

    const allowedWithNormalizedSlash = await fetch(`${api.baseUrl}/api/v1/health/live`, {
      headers: { Origin: 'https://app.forgecore.example' },
    });
    assert.equal(allowedWithNormalizedSlash.status, 200);

    const forwardedSameOrigin = await fetch(`${api.baseUrl}/api/v1/health/live`, {
      headers: {
        Origin: 'https://proxy.forgecore.example',
        'X-Forwarded-Host': 'proxy.forgecore.example',
      },
    });
    assert.equal(forwardedSameOrigin.status, 200);

    const appUrlOrigin = await fetch(`${api.baseUrl}/api/v1/health/live`, {
      headers: { Origin: 'https://ais-pre-test.asia-east1.run.app' },
    });
    assert.equal(appUrlOrigin.status, 200);

    const disallowedCors = await fetch(`${api.baseUrl}/api/v1/health/live`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(disallowedCors.status, 403);
    const corsJson = (await disallowedCors.json()) as { error: { code: string } };
    assert.equal(corsJson.error.code, 'CORS_FORBIDDEN');
  } finally {
    await api.close();
    if (prevOrigins === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = prevOrigins;
    if (prevAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevAppUrl;
  }
});
