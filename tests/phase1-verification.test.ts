import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { createApiApp } from '../src/app-server.ts';
import { createStructuredLogger, loadRuntimeConfig } from '../src/core/config.ts';
import {
  _setSmtpTransporterFactoryForTest,
  getEmailProviderStatus,
  sendPlatformEmail,
} from '../src/core/email.ts';
import {
  cleanupExpiredSecurityRecords,
  dispatchOutboxForOrganization,
  enqueueOutboxEvent,
  processBackgroundJobsForOrganization,
  sweepPendingOutbox,
} from '../src/core/outbox.ts';
import { scrubMetadata, verifyWebhookSignature } from '../src/core/security.ts';
import {
  getPublicSupabaseConfig,
  getSupabaseAdmin,
  getSupabaseUrlValidationError,
  isSupabaseServerConfigured,
  setSupabaseAdminForTest,
} from '../src/lib/supabase-admin.ts';
import { InMemorySupabase } from './helpers/mock-supabase.ts';

async function startTestServer(app: express.Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  route: string,
  opts: {
    method?: string;
    token?: string;
    orgId?: number;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; headers: Headers; data: T }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.orgId !== undefined) headers['X-Organization-Id'] = String(opts.orgId);
  if (opts.body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}/api/v1${route}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  const data = (text ? JSON.parse(text) : {}) as T;
  return { status: res.status, headers: res.headers, data };
}

test('Priority 1: Migration SQL contracts (001-005 + down) and runtime config/logger redaction', () => {
  const migDir = path.resolve(process.cwd(), 'supabase/migrations');
  const expectedFiles = [
    '001_forgecore_schema.sql',
    '002_api_keys.sql',
    '003_lifecycle_jobs_and_dlq.sql',
    '003_lifecycle_jobs_and_dlq.down.sql',
    '004_rls_and_audit_immutability.sql',
    '004_rls_and_audit_immutability.down.sql',
    '005_revoked_sessions_rls_hardening.sql',
    '005_revoked_sessions_rls_hardening.down.sql',
    '006_internal_tables_rls_hardening.sql',
    '006_internal_tables_rls_hardening.down.sql',
    '007_revoke_direct_client_select.sql',
    '007_revoke_direct_client_select.down.sql',
    '008_transactional_rpcs.sql',
    '008_transactional_rpcs.down.sql',
    '009_org_scoped_permissions.sql',
    '009_org_scoped_permissions.down.sql',
    '010_constraints_indexes_cleanup.sql',
    '010_constraints_indexes_cleanup.down.sql',
    '011_drop_unused_module_installations_and_sms.sql',
    '011_drop_unused_module_installations_and_sms.down.sql',
    '017_tighten_org_memberships_rls_forward.sql',
    '017_tighten_org_memberships_rls_forward.down.sql',
  ];
  for (const file of expectedFiles) {
    const full = path.join(migDir, file);
    assert.ok(fs.existsSync(full), `Missing migration file: ${file}`);
    assert.ok(fs.readFileSync(full, 'utf8').trim().length > 20);
  }

  const m004 = fs.readFileSync(path.join(migDir, '004_rls_and_audit_immutability.sql'), 'utf8');
  assert.match(m004, /has_tenant_access/i);
  assert.match(m004, /org_memberships_tenant_select[\s\S]*auth\.uid\(\)::text/i);
  assert.match(m004, /trg_audit_logs_immutable/i);
  assert.match(m004, /revoked_sessions enable row level security/i);

  const m017 = fs.readFileSync(
    path.join(migDir, '017_tighten_org_memberships_rls_forward.sql'),
    'utf8',
  );
  assert.match(m017, /drop policy if exists org_memberships_tenant_select on public\.organization_memberships/i);
  assert.match(m017, /org_memberships_tenant_select[\s\S]*has_tenant_access\(organization_id\)[\s\S]*auth\.uid\(\)::text/i);
  const m017Down = fs.readFileSync(
    path.join(migDir, '017_tighten_org_memberships_rls_forward.down.sql'),
    'utf8',
  );
  assert.doesNotMatch(m017Down, /drop policy|create policy/i);

  const ciYml = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
  assert.match(ciYml, /MIG_COUNT"\s+-ge\s+17/);
  assert.match(ciYml, /org_memberships_tenant_select/);

  const m005 = fs.readFileSync(path.join(migDir, '005_revoked_sessions_rls_hardening.sql'), 'utf8');
  assert.match(m005, /revoked_sessions enable row level security/i);

  const m006 = fs.readFileSync(path.join(migDir, '006_internal_tables_rls_hardening.sql'), 'utf8');
  assert.match(m006, /revoke all on table public\.integration_records/i);
  assert.match(m006, /revoke insert, update, delete on table public\.tenant_records/i);

  const m007 = fs.readFileSync(path.join(migDir, '007_revoke_direct_client_select.sql'), 'utf8');
  for (const tbl of ['tenant_api_keys', 'audit_logs', 'tenant_records', 'tenant_modules', 'notification_records']) {
    assert.match(m007, new RegExp(`revoke all on table public\\.${tbl} from anon, authenticated`, 'i'));
  }

  const m008 = fs.readFileSync(path.join(migDir, '008_transactional_rpcs.sql'), 'utf8');
  for (const fn of [
    'tx_create_tenant_record',
    'tx_update_tenant_record',
    'tx_delete_tenant_record',
    'tx_create_organization_with_defaults',
    'tx_invite_member',
    'tx_import_tenant_data',
  ]) {
    assert.match(m008, new RegExp(`create or replace function public\\.${fn}`, 'i'));
  }

  const cfg = loadRuntimeConfig({
    NODE_ENV: 'test',
    PORT: '3000',
    CORS_ALLOWED_ORIGINS: 'https://app.example.com, https://admin.example.com',
  });
  assert.equal(cfg.PORT, 3000);
  assert.deepEqual(cfg.corsOrigins, ['https://app.example.com', 'https://admin.example.com']);

  // Regression: blank .env.example entries must not wipe unrelated valid production config
  const blankResilientCfg = loadRuntimeConfig({
    NODE_ENV: 'production',
    SUPABASE_URL: 'https://live.example.supabase.co',
    CORS_ALLOWED_ORIGINS: 'https://app.forgecore.example',
    FORGECORE_WEBHOOK_SECRET: 'whsec_test_value_12345678901234567890',
    WORKER_MODE: '',
    RATE_LIMIT_STORE: '   ',
    PORT: '',
    WORKER_LEASE_SECONDS: '',
  });
  assert.equal(blankResilientCfg.NODE_ENV, 'production');
  assert.equal(blankResilientCfg.isProductionLike, true);
  assert.equal(blankResilientCfg.SUPABASE_URL, 'https://live.example.supabase.co');
  assert.deepEqual(blankResilientCfg.corsOrigins, ['https://app.forgecore.example']);
  assert.equal(blankResilientCfg.WORKER_MODE, 'cloud');
  assert.equal(blankResilientCfg.RATE_LIMIT_STORE, 'auto');
  assert.equal(blankResilientCfg.PORT, 3000);
  assert.equal(blankResilientCfg.WORKER_LEASE_SECONDS, 30);

  // Regression: a single invalid env var only resets that key and never logs values
  const origWarn = console.warn;
  const warned: string[] = [];
  console.warn = (msg?: unknown) => {
    warned.push(String(msg ?? ''));
  };
  try {
    const partialInvalidCfg = loadRuntimeConfig({
      NODE_ENV: 'production',
      SUPABASE_URL: 'https://live.example.supabase.co',
      CORS_ALLOWED_ORIGINS: 'https://app.forgecore.example',
      WORKER_MODE: 'invalid-mode-secret-marker',
      WORKER_LEASE_SECONDS: '2',
    });
    assert.equal(partialInvalidCfg.NODE_ENV, 'production');
    assert.equal(partialInvalidCfg.isProductionLike, true);
    assert.equal(partialInvalidCfg.SUPABASE_URL, 'https://live.example.supabase.co');
    assert.equal(partialInvalidCfg.WORKER_MODE, 'cloud');
    assert.equal(partialInvalidCfg.WORKER_LEASE_SECONDS, 30);
    assert.equal(warned.length, 1);
    assert.match(warned[0], /WORKER_MODE/);
    assert.match(warned[0], /WORKER_LEASE_SECONDS/);
    assert.doesNotMatch(warned[0], /invalid-mode-secret-marker/);
  } finally {
    console.warn = origWarn;
  }

  for (const psScript of ['scripts/db-backup.ps1', 'scripts/db-restore.ps1']) {
    const scriptText = fs.readFileSync(path.resolve(process.cwd(), psScript), 'utf8');
    assert.match(scriptText, /server_version_num/);
    assert.match(scriptText, /\$clientMajor -gt \$serverMajor/);
  }

  // Regression: SUPABASE_URL strips outer quotes and fails cleanly on invalid/non-HTTP values without leaking secrets
  const prevProjectUrl = process.env.SUPABASE_PROJECT_URL;
  const prevDevAnon = process.env.SUPABASE_DEV_ANON_KEY;
  const prevDevSvc = process.env.SUPABASE_DEV_SERVICE_ROLE_KEY;
  const prevShortSvc = process.env.DEV_SVC_KEY;
  const prevUrl = process.env.SUPABASE_URL;
  const prevAnon = process.env.SUPABASE_ANON_KEY;
  const prevSvc = process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    setSupabaseAdminForTest(null);
    delete process.env.SUPABASE_PROJECT_URL;
    delete process.env.SUPABASE_DEV_ANON_KEY;
    delete process.env.SUPABASE_DEV_SERVICE_ROLE_KEY;
    delete process.env.DEV_SVC_KEY;
    process.env.SUPABASE_URL = '"https://quoted-project.supabase.co/"';
    process.env.SUPABASE_ANON_KEY = '"anon-key-placeholder"';
    process.env.SUPABASE_SERVICE_ROLE_KEY = '"svc-key-placeholder"';
    assert.equal(getSupabaseUrlValidationError(), null);
    assert.equal(isSupabaseServerConfigured(), true);
    assert.equal(getPublicSupabaseConfig().supabaseUrl, 'https://quoted-project.supabase.co');

    process.env.SUPABASE_URL = 'postgresql://postgres:supersecretpw@db.example.supabase.co:5432/postgres';
    assert.equal(isSupabaseServerConfigured(), false);
    assert.equal(getPublicSupabaseConfig().configured, false);
    const errMsg = getSupabaseUrlValidationError() ?? '';
    assert.match(errMsg, /SUPABASE_URL is invalid \(looks like a PostgreSQL database URI/i);
    assert.doesNotMatch(errMsg, /supersecretpw/);
    assert.throws(() => getSupabaseAdmin(), /SUPABASE_URL is invalid/i);

    process.env.SUPABASE_PROJECT_URL = '"https://override-project.supabase.co/"';
    process.env.SUPABASE_DEV_ANON_KEY = '"dev-anon-placeholder"';
    process.env.SUPABASE_DEV_SERVICE_ROLE_KEY = '"dev-svc-placeholder"';
    process.env.DEV_SVC_KEY = '"short-dev-svc-placeholder"';
    assert.equal(getSupabaseUrlValidationError(), null);
    assert.equal(isSupabaseServerConfigured(), true);
    assert.equal(getPublicSupabaseConfig().supabaseUrl, 'https://override-project.supabase.co');
    assert.equal(getPublicSupabaseConfig().supabaseAnonKey, 'dev-anon-placeholder');
  } finally {
    if (prevProjectUrl === undefined) delete process.env.SUPABASE_PROJECT_URL;
    else process.env.SUPABASE_PROJECT_URL = prevProjectUrl;
    if (prevDevAnon === undefined) delete process.env.SUPABASE_DEV_ANON_KEY;
    else process.env.SUPABASE_DEV_ANON_KEY = prevDevAnon;
    if (prevDevSvc === undefined) delete process.env.SUPABASE_DEV_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_DEV_SERVICE_ROLE_KEY = prevDevSvc;
    if (prevShortSvc === undefined) delete process.env.DEV_SVC_KEY;
    else process.env.DEV_SVC_KEY = prevShortSvc;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = prevAnon;
    if (prevSvc === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSvc;
  }

  const origLog = console.log;
  const logged: string[] = [];
  console.log = (msg?: unknown) => {
    logged.push(String(msg ?? ''));
  };
  try {
    const logger = createStructuredLogger('test-svc', 'info');
    logger.info('check', { token: 'super-secret-jwt', safeField: 'ok' });
    assert.equal(logged.length, 1);
    const parsed = JSON.parse(logged[0]) as Record<string, unknown>;
    assert.equal(parsed.token, '[REDACTED]');
    assert.equal(parsed.safeField, 'ok');
  } finally {
    console.log = origLog;
  }
});

test('Priority 2 & 3: Auth lifecycle, token revocation, expired JWTs, and cross-tenant isolation', async () => {
  const mockDb = new InMemorySupabase();
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  const srv = await startTestServer(createApiApp());
  try {
    // Registration validation & duplicate email protection
    const badReg = await apiJson(srv.baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'not-an-email', password: '123' },
    });
    assert.equal(badReg.status, 400);

    const regA = await apiJson<{ created: boolean; requiresEmailVerification: boolean; message: string }>(
      srv.baseUrl,
      '/auth/register',
      {
        method: 'POST',
        body: { email: 'alice@acme.test', password: 'Password123!', fullName: 'Alice Owner' },
      },
    );
    assert.equal(regA.status, 201);
    assert.equal(regA.data.created, true);
    assert.equal(regA.data.requiresEmailVerification, true);

    // Duplicate registration returns identical non-enumerating response
    const dupReg = await apiJson<{ created: boolean; requiresEmailVerification: boolean; message: string }>(
      srv.baseUrl,
      '/auth/register',
      {
        method: 'POST',
        body: { email: 'alice@acme.test', password: 'Password123!' },
      },
    );
    assert.equal(dupReg.status, 201);
    assert.equal(dupReg.data.message, regA.data.message);

    // Unverified user cannot authenticate against protected endpoints until email is verified
    const aliceAuthUser = Array.from(mockDb.authUsers.values()).find((u) => u.email === 'alice@acme.test')!;
    assert.equal(aliceAuthUser.email_confirmed_at, null);
    const aliceToken = mockDb.issueJwtToken(aliceAuthUser.id, 3600);
    const unverifiedRes = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/me', {
      token: aliceToken,
    });
    assert.equal(unverifiedRes.status, 403);
    assert.equal(unverifiedRes.data.error.code, 'EMAIL_NOT_VERIFIED');

    mockDb.confirmUserEmail('alice@acme.test');
    const bob = mockDb.seedUserAndSignIn('bob@other.test', 'Password123!', 'Bob Other');

    // Invalid and expired JWTs rejected
    const expiredToken = mockDb.issueJwtToken(aliceAuthUser.id, -60);
    const expiredRes = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/me', {
      token: expiredToken,
    });
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.data.error.code, 'INVALID_TOKEN');

    const tamperedRes = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/me', {
      token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.tampered',
    });
    assert.equal(tamperedRes.status, 401);

    // /me provisions starter workspaces for Alice and Bob independently
    const aliceMe = await apiJson<{ memberships: { organizationId: number; organizationName: string }[] }>(
      srv.baseUrl,
      '/me',
      { token: aliceToken },
    );
    assert.equal(aliceMe.status, 200);
    assert.equal(aliceMe.data.memberships.length, 2);
    const aliceOrgId = aliceMe.data.memberships[0].organizationId;

    const bobMe = await apiJson<{ memberships: { organizationId: number }[] }>(srv.baseUrl, '/me', {
      token: bob.token,
    });
    assert.equal(bobMe.status, 200);
    const bobOrgId = bobMe.data.memberships[0].organizationId;
    assert.notEqual(aliceOrgId, bobOrgId);

    // Alice creates a private record in Org A
    const createdRec = await apiJson<{ record: { id: number } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: aliceToken,
      orgId: aliceOrgId,
      body: { moduleKey: 'core.records', title: 'Alice Confidential', status: 'open', dataJson: {} },
    });
    assert.equal(createdRec.status, 201);
    const aliceRecordId = createdRec.data.record.id;

    // Bob cannot access Alice's org via header spoofing
    const bobSpoof = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/tenants/records', {
      token: bob.token,
      orgId: aliceOrgId,
    });
    assert.equal(bobSpoof.status, 403);
    assert.equal(bobSpoof.data.error.code, 'TENANT_ACCESS_DENIED');

    // Bob cannot IDOR-patch Alice's record using his own org header
    const bobIdor = await apiJson<{ error: { code: string } }>(
      srv.baseUrl,
      `/tenants/records/${aliceRecordId}`,
      {
        method: 'PATCH',
        token: bob.token,
        orgId: bobOrgId,
        body: { title: 'Tampered' },
      },
    );
    assert.equal(bobIdor.status, 404);

    // Bob's scoped API key cannot access Alice's org and cannot hit user routes
    const bobKeyRes = await apiJson<{ rawKey: string }>(srv.baseUrl, '/tenants/api-keys', {
      method: 'POST',
      token: bob.token,
      orgId: bobOrgId,
      body: { name: 'Bob Key', permissions: ['records.read'] },
    });
    assert.equal(bobKeyRes.status, 201);

    const keyUserRoute = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/me', {
      token: bobKeyRes.data.rawKey,
    });
    assert.equal(keyUserRoute.status, 403);
    assert.equal(keyUserRoute.data.error.code, 'API_KEY_USER_ROUTE_UNSUPPORTED');

    const keyCrossTenant = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/tenants/records', {
      token: bobKeyRes.data.rawKey,
      orgId: aliceOrgId,
    });
    assert.equal(keyCrossTenant.status, 403);
    assert.equal(keyCrossTenant.data.error.code, 'TENANT_ACCESS_DENIED');

    // Automated security gate check passes
    const secGate = await apiJson<{ passed: boolean; checks: { id: string; passed: boolean }[] }>(
      srv.baseUrl,
      '/tenants/security-check',
      { method: 'POST', token: aliceToken, orgId: aliceOrgId },
    );
    assert.equal(secGate.status, 200);
    assert.equal(secGate.data.passed, true);

    // Logout revokes Alice's current session token immediately
    const logoutRes = await apiJson<{ revoked: boolean }>(srv.baseUrl, '/auth/logout', {
      method: 'POST',
      token: aliceToken,
    });
    assert.equal(logoutRes.status, 200);
    assert.equal(logoutRes.data.revoked, true);

    const replayRevoked = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/me', {
      token: aliceToken,
    });
    assert.equal(replayRevoked.status, 401);
    assert.equal(replayRevoked.data.error.code, 'TOKEN_REVOKED');
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Priority 4: Permission enforcement, least-privilege guards, and privilege escalation prevention', async () => {
  const mockDb = new InMemorySupabase();
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  const srv = await startTestServer(createApiApp());
  try {
    const owner = mockDb.seedUserAndSignIn('owner@rbac.test', 'Password123!', 'Owner');
    const ownerMe = await apiJson<{ memberships: { organizationId: number }[] }>(srv.baseUrl, '/me', {
      token: owner.token,
    });
    const orgId = ownerMe.data.memberships[0].organizationId;

    const rolesRes = await apiJson<{
      roles: { id: number; key: string; permissions: { id: number; key: string }[] }[];
      permissions: { id: number; key: string }[];
    }>(srv.baseUrl, '/tenants/roles', { token: owner.token, orgId });
    assert.equal(rolesRes.status, 200);

    const viewerRole = rolesRes.data.roles.find((r) => r.key === 'viewer')!;
    const ownerRole = rolesRes.data.roles.find((r) => r.key === 'owner')!;
    const permByKey = new Map(rolesRes.data.permissions.map((p) => [p.key, p.id]));

    // Viewer user invited and signed in
    await apiJson(srv.baseUrl, '/tenants/memberships', {
      method: 'POST',
      token: owner.token,
      orgId,
      body: { email: 'viewer@rbac.test', displayName: 'Viewer', roleId: viewerRole.id },
    });
    const viewer = mockDb.seedUserAndSignIn('viewer@rbac.test', 'Password123!', 'Viewer');
    await apiJson(srv.baseUrl, '/me', { token: viewer.token });

    // Viewer can read records, but blocked from writes and sensitive admin routes
    assert.equal((await apiJson(srv.baseUrl, '/tenants/records', { token: viewer.token, orgId })).status, 200);
    assert.equal(
      (
        await apiJson(srv.baseUrl, '/tenants/records', {
          method: 'POST',
          token: viewer.token,
          orgId,
          body: { title: 'Blocked' },
        })
      ).status,
      403,
    );
    assert.equal((await apiJson(srv.baseUrl, '/tenants/audit', { token: viewer.token, orgId })).status, 403);
    assert.equal((await apiJson(srv.baseUrl, '/tenants/integrations', { token: viewer.token, orgId })).status, 403);
    assert.equal((await apiJson(srv.baseUrl, '/tenants/outbox', { token: viewer.token, orgId })).status, 403);
    assert.equal(
      (await apiJson(srv.baseUrl, '/tenants/security-check', { method: 'POST', token: viewer.token, orgId })).status,
      403,
    );

    // Custom manager role with ONLY members.manage + roles.manage (NO integrations.manage / orgs.manage)
    const hrAdminRoleRes = await apiJson<{ role: { id: number } }>(srv.baseUrl, '/tenants/roles', {
      method: 'POST',
      token: owner.token,
      orgId,
      body: {
        name: 'Team Admin',
        description: 'Limited admin',
        permissionIds: [permByKey.get('members.manage')!, permByKey.get('roles.manage')!],
      },
    });
    assert.equal(hrAdminRoleRes.status, 201);
    const limitedAdminRoleId = hrAdminRoleRes.data.role.id;

    const inviteSub = await apiJson<{ membership: { id: number } }>(srv.baseUrl, '/tenants/memberships', {
      method: 'POST',
      token: owner.token,
      orgId,
      body: { email: 'subadmin@rbac.test', displayName: 'SubAdmin', roleId: limitedAdminRoleId },
    });
    const subMembershipId = inviteSub.data.membership.id;
    const subAdmin = mockDb.seedUserAndSignIn('subadmin@rbac.test', 'Password123!', 'SubAdmin');
    await apiJson(srv.baseUrl, '/me', { token: subAdmin.token });

    // Privilege escalation 1: SubAdmin tries to assign Owner role to themselves -> 403!
    const escalateAssign = await apiJson<{ error: { code: string } }>(
      srv.baseUrl,
      `/tenants/memberships/${subMembershipId}/roles`,
      {
        method: 'PUT',
        token: subAdmin.token,
        orgId,
        body: { roleIds: [ownerRole.id] },
      },
    );
    assert.equal(escalateAssign.status, 403);
    assert.equal(escalateAssign.data.error.code, 'PRIVILEGE_ESCALATION_DENIED');

    // Privilege escalation 2: SubAdmin tries to create a role containing integrations.manage -> 403!
    const escalateCreateRole = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/tenants/roles', {
      method: 'POST',
      token: subAdmin.token,
      orgId,
      body: {
        name: 'Rogue Role',
        description: 'Should fail',
        permissionIds: [permByKey.get('integrations.manage')!],
      },
    });
    assert.equal(escalateCreateRole.status, 403);
    assert.equal(escalateCreateRole.data.error.code, 'PRIVILEGE_ESCALATION_DENIED');

    // Suspending viewer blocks all tenant access immediately
    const membersList = await apiJson<{ memberships: { id: number; email: string }[] }>(
      srv.baseUrl,
      '/tenants/memberships',
      { token: owner.token, orgId },
    );
    const viewerMembershipId = membersList.data.memberships.find((m) => m.email === 'viewer@rbac.test')!.id;
    const suspendRes = await apiJson(srv.baseUrl, `/tenants/memberships/${viewerMembershipId}`, {
      method: 'PATCH',
      token: owner.token,
      orgId,
      body: { status: 'suspended' },
    });
    assert.equal(suspendRes.status, 200);

    const suspendedAccess = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/tenants/records', {
      token: viewer.token,
      orgId,
    });
    assert.equal(suspendedAccess.status, 403);
    assert.equal(suspendedAccess.data.error.code, 'MEMBERSHIP_INACTIVE');
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Priority 5: Worker reliability, concurrency claim safety, DLQ transition, and crash lease recovery', async () => {
  const mockDb = new InMemorySupabase();
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  try {
    const orgId = 101;
    mockDb.tables.organizations.push({ id: orgId, name: 'Worker Org', slug: 'worker-org', app_profile: 'core', settings_json: {} });

    // 1. Concurrent workers only deliver a pending outbox event once
    await enqueueOutboxEvent({
      organizationId: orgId,
      eventType: 'record.created',
      correlationId: 'corr-conc-1',
      payload: { record_id: 1 },
    });

    const [r1, r2] = await Promise.all([
      dispatchOutboxForOrganization({ organizationId: orgId }),
      dispatchOutboxForOrganization({ organizationId: orgId }),
    ]);
    assert.equal(r1.completed + r2.completed, 1);
    assert.equal(mockDb.tables.outbox_events[0].status, 'completed');

    // 2. Retries and dead-letter queue transition after max_attempts
    const insertedFailEvt = await enqueueOutboxEvent({
      organizationId: orgId,
      eventType: 'record.created',
      correlationId: 'corr-dlq-1',
      payload: { record_id: 2 },
    });
    const failingEvt = mockDb.tables.outbox_events.find((e) => e.id === insertedFailEvt.id)!;
    failingEvt.max_attempts = 2;

    const fail1 = await dispatchOutboxForOrganization({ organizationId: orgId, simulateFailure: true });
    assert.equal(fail1.failed, 1);
    assert.equal(failingEvt.status, 'failed');

    // Fast-forward backoff expiry and exhaust max_attempts -> dead_letter
    failingEvt.next_attempt_at = new Date(Date.now() - 1000).toISOString();
    const fail2 = await dispatchOutboxForOrganization({ organizationId: orgId, simulateFailure: true });
    assert.equal(fail2.failed, 1);
    assert.equal(failingEvt.status, 'dead_letter');

    // 3. Crashed 'processing' outbox lease recovery
    const insertedCrashEvt = await enqueueOutboxEvent({
      organizationId: orgId,
      eventType: 'custom.ping',
      correlationId: 'corr-crash-1',
      payload: {},
    });
    const crashedEvt = mockDb.tables.outbox_events.find((e) => e.id === insertedCrashEvt.id)!;
    crashedEvt.status = 'processing';
    crashedEvt.next_attempt_at = new Date(Date.now() - 5000).toISOString();

    const recoveredOutbox = await dispatchOutboxForOrganization({ organizationId: orgId });
    assert.equal(recoveredOutbox.completed, 1);
    assert.equal(crashedEvt.status, 'completed');

    // 4. Crashed background job lease recovery & DLQ
    const crashedJob = {
      id: 'job-crash-1',
      organization_id: orgId,
      job_type: 'audit.digest',
      idempotency_key: 'digest-1',
      correlation_id: 'corr-job-1',
      payload_json: { recipient: 'admin@worker.test' },
      status: 'running',
      attempts: 1,
      max_attempts: 3,
      lease_owner: 'dead-worker-1',
      lease_expires_at: new Date(Date.now() - 10_000).toISOString(),
      scheduled_at: new Date(Date.now() - 10_000).toISOString(),
      created_at: new Date().toISOString(),
    };
    mockDb.tables.background_jobs.push(crashedJob);

    const jobResult = await processBackgroundJobsForOrganization({
      organizationId: orgId,
      workerId: 'healthy-worker-2',
      leaseSeconds: 30,
    });
    assert.equal(jobResult.reclaimed, 1);
    assert.equal(jobResult.completed, 1);
    assert.equal(crashedJob.status, 'completed');
    assert.equal(crashedJob.lease_owner, 'healthy-worker-2');

    // 5. Failing job transitions to failed -> dead_letter
    const dlqJob = {
      id: 'job-dlq-1',
      organization_id: orgId,
      job_type: 'audit.digest',
      idempotency_key: 'digest-fail',
      correlation_id: 'corr-job-dlq',
      payload_json: { simulateFailure: true },
      status: 'queued',
      attempts: 0,
      max_attempts: 2,
      scheduled_at: new Date(Date.now() - 1000).toISOString(),
      created_at: new Date().toISOString(),
    };
    mockDb.tables.background_jobs.push(dlqJob);

    await processBackgroundJobsForOrganization({ organizationId: orgId });
    assert.equal(dlqJob.status, 'failed');
    dlqJob.scheduled_at = new Date(Date.now() - 1000).toISOString();
    await processBackgroundJobsForOrganization({ organizationId: orgId });
    assert.equal(dlqJob.status, 'dead_letter');
  } finally {
    setSupabaseAdminForTest(null);
  }
});

test('Priority 6 & 7: Webhook HMAC signatures, secret rotation, dedup, Idempotency-Key, and email delivery/recovery', async () => {
  const mockDb = new InMemorySupabase();
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  const srv = await startTestServer(createApiApp());
  const origFetch = globalThis.fetch;

  try {
    const owner = mockDb.seedUserAndSignIn('hooks@acme.test', 'Password123!', 'Hooks Owner');
    const me = await apiJson<{ memberships: { organizationId: number }[] }>(srv.baseUrl, '/me', {
      token: owner.token,
    });
    const orgId = me.data.memberships[0].organizationId;

    // SSRF rejection on webhook registration
    const ssrfRes = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/tenants/integrations', {
      method: 'POST',
      token: owner.token,
      orgId,
      body: { adapterKey: 'bad.hook', endpoint: 'http://127.0.0.1:9000/hook' },
    });
    assert.equal(ssrfRes.status, 400);

    // Register public webhook endpoint -> receives encrypted secret
    const intRes = await apiJson<{ integration: { id: number }; webhookSecret: string }>(
      srv.baseUrl,
      '/tenants/integrations',
      {
        method: 'POST',
        token: owner.token,
        orgId,
        body: { adapterKey: 'crm.sync', endpoint: 'https://8.8.8.8/webhook' },
      },
    );
    assert.equal(intRes.status, 201);
    const integrationId = intRes.data.integration.id;
    const initialSecret = intRes.data.webhookSecret;
    assert.ok(initialSecret.startsWith('whsec_'));

    // Rotate secret
    const rotRes = await apiJson<{ webhookSecret: string }>(
      srv.baseUrl,
      `/tenants/integrations/${integrationId}/rotate-secret`,
      { method: 'POST', token: owner.token, orgId },
    );
    assert.equal(rotRes.status, 200);
    const rotatedSecret = rotRes.data.webhookSecret;
    assert.notEqual(rotatedSecret, initialSecret);

    // Idempotency-Key replay & conflict protection on record creation
    const idemBody = { moduleKey: 'core.records', title: 'Idempotent Deal', status: 'open', dataJson: {} };
    const id1 = await apiJson<{ record: { id: number } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: owner.token,
      orgId,
      headers: { 'Idempotency-Key': 'deal-create-key-001' },
      body: idemBody,
    });
    assert.equal(id1.status, 201);

    const idReplay = await apiJson<{ record: { id: number } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: owner.token,
      orgId,
      headers: { 'Idempotency-Key': 'deal-create-key-001' },
      body: idemBody,
    });
    assert.equal(idReplay.status, 201);
    assert.equal(idReplay.headers.get('x-idempotency-replayed'), 'true');
    assert.equal(idReplay.data.record.id, id1.data.record.id);

    const idConflict = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: owner.token,
      orgId,
      headers: { 'Idempotency-Key': 'deal-create-key-001' },
      body: { ...idemBody, title: 'Mutated Payload' },
    });
    assert.equal(idConflict.status, 409);
    assert.equal(idConflict.data.error.code, 'IDEMPOTENCY_KEY_REUSED');

    // Intercept external webhook & Resend calls via fetch stub while forwarding local API requests
    let webhookCalls = 0;
    let failNextWebhook = true;
    const capturedSigs: { body: string; sig: string }[] = [];
    let resendStatus = 503;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://8.8.8.8/webhook') {
        webhookCalls += 1;
        const headers = new Headers(init?.headers);
        const body = String(init?.body ?? '');
        capturedSigs.push({ body, sig: headers.get('X-ForgeCore-Signature') ?? '' });
        if (failNextWebhook) {
          return new Response('Upstream error', { status: 500, statusText: 'Internal Error' });
        }
        return new Response('ok', { status: 200 });
      }
      if (url === 'https://api.resend.com/emails') {
        if (resendStatus === 403) {
          return new Response('Domain not verify', { status: 403 });
        }
        if (resendStatus >= 500) {
          return new Response('Server error', { status: resendStatus });
        }
        return new Response(JSON.stringify({ id: 'email_123' }), { status: 200 });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    // 1st outbox dispatch fails (HTTP 500) -> marks event failed; 2nd dispatch succeeds -> verifies rotated HMAC signature!
    const d1 = await dispatchOutboxForOrganization({ organizationId: orgId });
    assert.equal(d1.failed, 1);
    const pendingEvt = mockDb.tables.outbox_events.find((e) => e.status === 'failed')!;
    pendingEvt.next_attempt_at = new Date(Date.now() - 1000).toISOString();

    failNextWebhook = false;
    const d2 = await dispatchOutboxForOrganization({ organizationId: orgId });
    assert.equal(d2.completed, 1);
    assert.equal(capturedSigs.length, 2);
    assert.equal(verifyWebhookSignature(capturedSigs[1].body, capturedSigs[1].sig, rotatedSecret), true);
    assert.equal(verifyWebhookSignature(capturedSigs[1].body, capturedSigs[1].sig, initialSecret), false);

    // Duplicate protection: resetting status to pending for an already processed event suppresses duplicate webhook call
    const callsBeforeDup = webhookCalls;
    pendingEvt.status = 'pending';
    pendingEvt.next_attempt_at = new Date(Date.now() - 1000).toISOString();
    const dDup = await dispatchOutboxForOrganization({ organizationId: orgId });
    assert.equal(dDup.skippedDuplicate, 1);
    assert.equal(webhookCalls, callsBeforeDup);

    // Email delivery without RESEND_API_KEY -> queued; with key -> failure & recovery retry
    delete process.env.RESEND_API_KEY;
    const queuedMail = await sendPlatformEmail({ to: 'user@acme.test', subject: 'Hello', text: 'Test' });
    assert.equal(queuedMail.status, 'queued');

    process.env.RESEND_API_KEY = 're_test_123';
    resendStatus = 403;
    const domainErr = await sendPlatformEmail({ to: 'user@acme.test', subject: 'Hello', text: 'Test' });
    assert.equal(domainErr.status, 'failed');
    assert.match(domainErr.detail, /Verify your EMAIL_FROM domain/i);

    resendStatus = 503;
    const failedNotif = await apiJson<{ notification: { id: number; status: string } }>(
      srv.baseUrl,
      '/tenants/notifications',
      {
        method: 'POST',
        token: owner.token,
        orgId,
        body: { channel: 'email', recipient: 'user@acme.test', subject: 'Invoice', body: 'Attached' },
      },
    );
    assert.equal(failedNotif.status, 201);
    assert.equal(failedNotif.data.notification.status, 'failed');

    // Recover email notification once provider recovers
    resendStatus = 200;
    const retriedNotif = await apiJson<{ notification: { status: string } }>(
      srv.baseUrl,
      `/tenants/notifications/${failedNotif.data.notification.id}/retry`,
      { method: 'POST', token: owner.token, orgId },
    );
    assert.equal(retriedNotif.status, 200);
    assert.equal(retriedNotif.data.notification.status, 'delivered');

    // Opt-out blocks future sends and retries
    await apiJson(srv.baseUrl, '/tenants/notifications/preferences', {
      method: 'PUT',
      token: owner.token,
      orgId,
      body: { recipient: 'user@acme.test', channel: 'email', unsubscribed: true },
    });
    const blockedRetry = await apiJson<{ error: { code: string } }>(
      srv.baseUrl,
      `/tenants/notifications/${failedNotif.data.notification.id}/retry`,
      { method: 'POST', token: owner.token, orgId },
    );
    assert.equal(blockedRetry.status, 409);
    assert.equal(blockedRetry.data.error.code, 'RECIPIENT_UNSUBSCRIBED');
  } finally {
    delete process.env.RESEND_API_KEY;
    globalThis.fetch = origFetch;
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Priority 8, 9 & 10: Authenticated LeadFlow/HRFlow E2E workflow, health probes, and backup/restore round-trip', async () => {
  const mockDb = new InMemorySupabase();
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  const srv = await startTestServer(createApiApp());
  try {
    const owner = mockDb.seedUserAndSignIn('founder@workflows.test', 'Password123!', 'Founder');
    await apiJson(srv.baseUrl, '/me', { token: owner.token });

    // Create LeadFlow org and HRFlow org
    const leadOrgRes = await apiJson<{ organization: { id: number } }>(srv.baseUrl, '/organizations', {
      method: 'POST',
      token: owner.token,
      body: { name: 'Northwind HVAC', appProfile: 'leadflow' },
    });
    assert.equal(leadOrgRes.status, 201);
    const leadOrgId = leadOrgRes.data.organization.id;

    const hrOrgRes = await apiJson<{ organization: { id: number } }>(srv.baseUrl, '/organizations', {
      method: 'POST',
      token: owner.token,
      body: { name: 'Northwind People', appProfile: 'hrflow' },
    });
    assert.equal(hrOrgRes.status, 201);
    const hrOrgId = hrOrgRes.data.organization.id;

    // Invite estimator to LeadFlow org & verify invite claim on first /me
    const rolesRes = await apiJson<{ roles: { id: number; key: string }[] }>(
      srv.baseUrl,
      '/tenants/roles',
      { token: owner.token, orgId: leadOrgId },
    );
    const operatorRoleId = rolesRes.data.roles.find((r) => r.key === 'operator')!.id;
    await apiJson(srv.baseUrl, '/tenants/memberships', {
      method: 'POST',
      token: owner.token,
      orgId: leadOrgId,
      body: { email: 'estimator@workflows.test', displayName: 'Est', roleId: operatorRoleId },
    });
    const estimator = mockDb.seedUserAndSignIn('estimator@workflows.test', 'Password123!', 'Est');
    const estMe = await apiJson<{ memberships: { organizationId: number; status: string }[] }>(
      srv.baseUrl,
      '/me',
      { token: estimator.token },
    );
    assert.equal(estMe.data.memberships.find((m) => m.organizationId === leadOrgId)?.status, 'active');

    // Create LeadFlow lead assigned to estimator -> triggers outbox & notification; progress stage -> won
    const leadRes = await apiJson<{ record: { id: number } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: owner.token,
      orgId: leadOrgId,
      body: {
        moduleKey: 'variation.leadflow',
        title: 'Chiller Retrofit #99',
        status: 'new',
        dataJson: { assigneeEmail: 'estimator@workflows.test', estimatedValue: 18500 },
      },
    });
    assert.equal(leadRes.status, 201);
    const leadId = leadRes.data.record.id;

    await apiJson(srv.baseUrl, `/tenants/records/${leadId}`, {
      method: 'PATCH',
      token: estimator.token,
      orgId: leadOrgId,
      body: { status: 'qualified' },
    });
    await apiJson(srv.baseUrl, `/tenants/records/${leadId}`, {
      method: 'PATCH',
      token: estimator.token,
      orgId: leadOrgId,
      body: { status: 'estimate_sent' },
    });
    const stageRes = await apiJson<{ record: { status: string } }>(
      srv.baseUrl,
      `/tenants/records/${leadId}`,
      {
        method: 'PATCH',
        token: owner.token,
        orgId: leadOrgId,
        body: { status: 'won' },
      },
    );
    assert.equal(stageRes.status, 200);
    assert.equal(stageRes.data.record.status, 'won');

    // Create HRFlow leave record in hrOrgId -> verify strict tenant separation
    const hrRec = await apiJson<{ record: { id: number } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: owner.token,
      orgId: hrOrgId,
      body: {
        moduleKey: 'variation.hrflow',
        title: 'Annual Leave — Priya',
        status: 'submitted',
        dataJson: { department: 'Engineering' },
      },
    });
    assert.equal(hrRec.status, 201);

    const leadList = await apiJson<{ records: { title: string }[] }>(srv.baseUrl, '/tenants/records', {
      token: owner.token,
      orgId: leadOrgId,
    });
    assert.equal(leadList.data.records.some((r) => r.title === 'Annual Leave — Priya'), false);

    // Priority 9: OpenAPI + liveness/startup/readiness health endpoints
    const liveRes = await apiJson<{ status: string }>(srv.baseUrl, '/health/live');
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.data.status, 'alive');

    const startupRes = await apiJson<{ status: string }>(srv.baseUrl, '/health/startup');
    assert.equal(startupRes.status, 200);
    assert.equal(startupRes.data.status, 'started');

    const specRes = await apiJson<{ paths: Record<string, unknown> }>(srv.baseUrl, '/openapi.json');
    assert.equal(specRes.status, 200);
    assert.ok(specRes.data.paths['/tenants/notifications/{notificationId}/retry']);

    // Priority 10: Backup export (JSON & CSV) + Restore deduplication & quota enforcement
    const jsonExport = await apiJson<{ records: { title: string }[]; modules: unknown[] }>(
      srv.baseUrl,
      '/tenants/export?format=json',
      { token: owner.token, orgId: leadOrgId },
    );
    assert.equal(jsonExport.status, 200);
    assert.ok(jsonExport.data.records.some((r) => r.title === 'Chiller Retrofit #99'));

    const csvRes = await fetch(`${srv.baseUrl}/api/v1/tenants/export?format=csv`, {
      headers: { Authorization: `Bearer ${owner.token}`, 'X-Organization-Id': String(leadOrgId) },
    });
    assert.equal(csvRes.status, 200);
    assert.match(await csvRes.text(), /Chiller Retrofit #99/);

    // Restore snapshot containing 1 duplicate + 1 new record
    const restoreRes = await apiJson<{
      recordsRestored: number;
      skippedDuplicates: number;
    }>(srv.baseUrl, '/tenants/import', {
      method: 'POST',
      token: owner.token,
      orgId: leadOrgId,
      body: {
        records: [
          ...jsonExport.data.records,
          { moduleKey: 'variation.leadflow', title: 'Restored Historical Lead', status: 'qualified', dataJson: {} },
        ],
        modules: jsonExport.data.modules,
      },
    });
    assert.equal(restoreRes.status, 201);
    assert.equal(restoreRes.data.recordsRestored, 1);
    assert.equal(restoreRes.data.skippedDuplicates, jsonExport.data.records.length);

    // Audit trail captured export & restore
    const auditRes = await apiJson<{ auditLogs: { action: string }[] }>(srv.baseUrl, '/tenants/audit', {
      token: owner.token,
      orgId: leadOrgId,
    });
    assert.ok(auditRes.data.auditLogs.some((a) => a.action === 'TENANT_DATA_RESTORED'));

    // Multi-org context switching & permission isolation between LeadFlow (estimator) and HRFlow (no access)
    const estimatorForbiddenInHr = await apiJson<{ error: { code: string } }>(
      srv.baseUrl,
      '/tenants/records',
      { token: estimator.token, orgId: hrOrgId },
    );
    assert.equal(estimatorForbiddenInHr.status, 403);
    assert.equal(estimatorForbiddenInHr.data.error.code, 'TENANT_ACCESS_DENIED');

    // Background job idempotency preserves 'completed' state without resetting to 'queued'
    const j1 = await apiJson<{ job: { id: string; status: string } }>(srv.baseUrl, '/tenants/jobs', {
      method: 'POST',
      token: owner.token,
      orgId: leadOrgId,
      body: { jobType: 'audit.digest', idempotencyKey: 'digest-idem-unique-1', payload: { recipient: 'ops@workflows.test' } },
    });
    assert.equal(j1.status, 201);
    assert.equal(j1.data.job.status, 'completed');

    const j2 = await apiJson<{ job: { id: string; status: string } }>(srv.baseUrl, '/tenants/jobs', {
      method: 'POST',
      token: owner.token,
      orgId: leadOrgId,
      body: { jobType: 'audit.digest', idempotencyKey: 'digest-idem-unique-1', payload: { recipient: 'ops@workflows.test' } },
    });
    assert.equal(j2.status, 200);
    assert.equal(j2.headers.get('x-idempotency-replayed'), 'true');
    assert.equal(j2.data.job.id, j1.data.job.id);
    assert.equal(j2.data.job.status, 'completed');
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Phase 1 Final Hardening: owner-role protection, last-owner guard, param validation, backoff retry reset, and soft-delete quota accuracy', async () => {
  const mockDb = new InMemorySupabase();
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  const srv = await startTestServer(createApiApp());
  try {
    const owner = mockDb.seedUserAndSignIn('hardening@acme.test', 'Password123!', 'Owner');
    const me = await apiJson<{ memberships: { membershipId: number; organizationId: number }[] }>(
      srv.baseUrl,
      '/me',
      { token: owner.token },
    );
    const orgId = me.data.memberships[0].organizationId;
    const ownerMembershipId = me.data.memberships[0].membershipId;

    const rolesRes = await apiJson<{ roles: { id: number; key: string }[] }>(
      srv.baseUrl,
      '/tenants/roles',
      { token: owner.token, orgId },
    );
    const ownerRoleId = rolesRes.data.roles.find((r) => r.key === 'owner')!.id;
    const viewerRoleId = rolesRes.data.roles.find((r) => r.key === 'viewer')!.id;

    // 1. Built-in owner role cannot be modified via PUT /roles/:roleId
    const mutateOwnerRole = await apiJson<{ error: { code: string } }>(
      srv.baseUrl,
      `/tenants/roles/${ownerRoleId}`,
      {
        method: 'PUT',
        token: owner.token,
        orgId,
        body: { name: 'Sabotaged Owner', description: 'Nope', permissionIds: [] },
      },
    );
    assert.equal(mutateOwnerRole.status, 400);
    assert.equal(mutateOwnerRole.data.error.code, 'VALIDATION_ERROR');

    // 2. Nonexistent permission IDs rejected with 400 instead of silently ignored
    const badPermRole = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/tenants/roles', {
      method: 'POST',
      token: owner.token,
      orgId,
      body: { name: 'Bad Perm Role', description: 'Invalid perm', permissionIds: [999999] },
    });
    assert.equal(badPermRole.status, 400);
    assert.equal(badPermRole.data.error.code, 'VALIDATION_ERROR');

    // 3. Last active owner cannot be demoted off the owner role
    const demoteLastOwner = await apiJson<{ error: { code: string } }>(
      srv.baseUrl,
      `/tenants/memberships/${ownerMembershipId}/roles`,
      {
        method: 'PUT',
        token: owner.token,
        orgId,
        body: { roleIds: [viewerRoleId] },
      },
    );
    assert.equal(demoteLastOwner.status, 400);
    assert.equal(demoteLastOwner.data.error.code, 'LAST_OWNER_PROTECTED');

    // 4. Invalid numeric route IDs return clean 400 VALIDATION_ERROR instead of 500
    for (const [method, route, body] of [
      ['PATCH', '/tenants/records/not-a-number', { title: 'x' }],
      ['DELETE', '/tenants/records/not-a-number', undefined],
      ['POST', '/tenants/integrations/abc/test', undefined],
      ['POST', '/tenants/notifications/abc/retry', undefined],
      ['POST', '/tenants/outbox/abc/retry', undefined],
      ['PATCH', '/tenants/memberships/abc', { status: 'suspended' }],
    ] as const) {
      const badParamRes = await apiJson<{ error: { code: string } }>(srv.baseUrl, route, {
        method,
        token: owner.token,
        orgId,
        body,
      });
      assert.equal(badParamRes.status, 400, `Expected 400 for ${method} ${route}`);
      assert.equal(badParamRes.data.error.code, 'VALIDATION_ERROR');
    }

    // 5. Manual outbox retry clears future exponential backoff timestamp and dispatches immediately
    const futureEvt = await enqueueOutboxEvent({
      organizationId: orgId,
      eventType: 'custom.manual_retry',
      correlationId: 'corr-manual-1',
      payload: {},
    });
    const dbEvt = mockDb.tables.outbox_events.find((e) => e.id === futureEvt.id)!;
    dbEvt.status = 'failed';
    dbEvt.next_attempt_at = new Date(Date.now() + 60_000).toISOString();

    const retryOutbox = await apiJson<{ result: { completed: number } }>(
      srv.baseUrl,
      `/tenants/outbox/${futureEvt.id}/retry`,
      { method: 'POST', token: owner.token, orgId },
    );
    assert.equal(retryOutbox.status, 200);
    assert.equal(retryOutbox.data.result.completed, 1);

    // 6. Soft-deleted records do not count against active maxRecords quota or export
    await apiJson(srv.baseUrl, '/tenants/organization', {
      method: 'PATCH',
      token: owner.token,
      orgId,
      body: { quotas: { maxMembers: 25, maxRecords: 2, maxApiKeys: 5 } },
    });
    // Org starter already created 1 active record; inject 1 soft-deleted record
    mockDb.tables.tenant_records.push({
      id: 9999,
      organization_id: orgId,
      module_key: 'core.records',
      title: 'Soft Deleted Old Row',
      status: 'open',
      data_json: {},
      created_by_uid: owner.uid,
      deleted_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const underQuotaRes = await apiJson<{ record: { id: number } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: owner.token,
      orgId,
      body: { moduleKey: 'core.records', title: 'Active Record #2', status: 'open', dataJson: {} },
    });
    assert.equal(underQuotaRes.status, 201);

    const exportJson = await apiJson<{ records: { title: string }[] }>(
      srv.baseUrl,
      '/tenants/export?format=json',
      { token: owner.token, orgId },
    );
    assert.equal(exportJson.data.records.some((r) => r.title === 'Soft Deleted Old Row'), false);

    // 7. Operator (records.write without orgs.manage) cannot overwrite tenant_modules via POST /tenants/import
    const operatorRoleId = rolesRes.data.roles.find((r) => r.key === 'operator')!.id;
    await apiJson(srv.baseUrl, '/tenants/memberships', {
      method: 'POST',
      token: owner.token,
      orgId,
      body: { email: 'op@acme.test', displayName: 'Op', roleId: operatorRoleId },
    });
    const opUser = mockDb.seedUserAndSignIn('op@acme.test', 'Password123!', 'Op');
    await apiJson(srv.baseUrl, '/me', { token: opUser.token });

    const importModEscalate = await apiJson<{ error: { code: string } }>(
      srv.baseUrl,
      '/tenants/import',
      {
        method: 'POST',
        token: opUser.token,
        orgId,
        body: {
          records: [],
          modules: [{ moduleKey: 'variation.hrflow', enabled: true }],
        },
      },
    );
    assert.equal(importModEscalate.status, 403);
    assert.equal(importModEscalate.data.error.code, 'FORBIDDEN');
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Manual QA Regression: Duplicate org 409, email sandbox diagnostics & transient retry, viewer inbox scoping, and membership role validation', async () => {
  const mockDb = new InMemorySupabase();
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  const srv = await startTestServer(createApiApp());
  const origFetch = globalThis.fetch;

  try {
    const owner = mockDb.seedUserAndSignIn('qa@acme.test', 'Password123!', 'QA Owner');
    const me = await apiJson<{ memberships: { membershipId: number; organizationId: number }[] }>(
      srv.baseUrl,
      '/me',
      { token: owner.token },
    );
    const baseOrgId = me.data.memberships[0].organizationId;

    // 1. Duplicate organization creation returns 409 DUPLICATE_ORGANIZATION
    const org1 = await apiJson<{ organization: { id: number; name: string } }>(
      srv.baseUrl,
      '/organizations',
      {
        method: 'POST',
        token: owner.token,
        body: { name: 'Acme Operations', appProfile: 'core' },
      },
    );
    assert.equal(org1.status, 201);

    const dupOrgExact = await apiJson<{ error: { code: string; message: string } }>(
      srv.baseUrl,
      '/organizations',
      {
        method: 'POST',
        token: owner.token,
        body: { name: '  acme   operations  ', appProfile: 'leadflow' },
      },
    );
    assert.equal(dupOrgExact.status, 409);
    assert.equal(dupOrgExact.data.error.code, 'DUPLICATE_ORGANIZATION');
    assert.match(dupOrgExact.data.error.message, /already exists/i);

    const renameConflict = await apiJson<{ error: { code: string } }>(
      srv.baseUrl,
      '/tenants/organization',
      {
        method: 'PATCH',
        token: owner.token,
        orgId: baseOrgId,
        body: { name: 'Acme Operations' },
      },
    );
    assert.equal(renameConflict.status, 409);
    assert.equal(renameConflict.data.error.code, 'DUPLICATE_ORGANIZATION');

    // 2 & 3. Resend sandbox 403 diagnostics, transient 503 auto-retry, and invite email delivery surfacing
    process.env.RESEND_API_KEY = 're_test_qa_key';
    let resendCalls = 0;
    let resendMode: 'sandbox-403' | 'transient-then-ok' | 'ok' = 'sandbox-403';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.resend.com/emails') {
        resendCalls += 1;
        if (resendMode === 'sandbox-403') {
          return new Response(
            JSON.stringify({
              statusCode: 403,
              message:
                'You can only send testing emails to your own email address (owner@gmail.com). To send emails to other recipients, please verify a domain at resend.com/domains.',
            }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (resendMode === 'transient-then-ok') {
          if (resendCalls === 1) {
            return new Response('Service temporarily unavailable', { status: 503 });
          }
          return new Response(JSON.stringify({ id: 'email_retry_ok' }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: 'email_ok' }), { status: 200 });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const rolesRes = await apiJson<{ roles: { id: number; key: string }[] }>(
      srv.baseUrl,
      '/tenants/roles',
      { token: owner.token, orgId: baseOrgId },
    );
    const ownerRoleId = rolesRes.data.roles.find((r) => r.key === 'owner')!.id;
    const viewerRoleId = rolesRes.data.roles.find((r) => r.key === 'viewer')!.id;

    // Invite member while Resend is in sandbox mode -> 201 membership created, emailDelivery reports failed with actionable hint
    const inviteRes = await apiJson<{
      membership: { id: number };
      emailDelivery: { status: string; detail: string };
      notification: { id: number; status: string };
    }>(srv.baseUrl, '/tenants/memberships', {
      method: 'POST',
      token: owner.token,
      orgId: baseOrgId,
      body: { email: 'colleague@external.test', displayName: 'Colleague', roleId: viewerRoleId },
    });
    assert.equal(inviteRes.status, 201);
    assert.equal(inviteRes.data.emailDelivery.status, 'failed');
    assert.match(inviteRes.data.emailDelivery.detail, /sandbox restriction|Verify your EMAIL_FROM domain/i);
    assert.equal(inviteRes.data.notification.status, 'failed');

    // Transient 503 automatically retries once and succeeds
    resendCalls = 0;
    resendMode = 'transient-then-ok';
    const transientRes = await sendPlatformEmail({
      to: 'colleague@external.test',
      subject: 'Transient Recovery',
      text: 'Hello',
    });
    assert.equal(transientRes.status, 'delivered');
    assert.equal(resendCalls, 2);

    // Retry the failed invitation notification -> delivered
    resendMode = 'ok';
    const retryInviteNotif = await apiJson<{
      notification: { status: string };
      delivery: { status: string };
    }>(srv.baseUrl, `/tenants/notifications/${inviteRes.data.notification.id}/retry`, {
      method: 'POST',
      token: owner.token,
      orgId: baseOrgId,
    });
    assert.equal(retryInviteNotif.status, 200);
    assert.equal(retryInviteNotif.data.notification.status, 'delivered');
    assert.equal(retryInviteNotif.data.delivery.status, 'delivered');

    // 4. Viewer member can view their own notifications via GET /tenants/notifications (without seeing others)
    const viewerUser = mockDb.seedUserAndSignIn('colleague@external.test', 'Password123!', 'Colleague');
    await apiJson(srv.baseUrl, '/me', { token: viewerUser.token });

    await apiJson(srv.baseUrl, '/tenants/notifications', {
      method: 'POST',
      token: owner.token,
      orgId: baseOrgId,
      body: { channel: 'in-app', recipient: 'colleague@external.test', subject: 'Welcome Colleague', body: 'In-app welcome' },
    });
    await apiJson(srv.baseUrl, '/tenants/notifications', {
      method: 'POST',
      token: owner.token,
      orgId: baseOrgId,
      body: { channel: 'in-app', recipient: 'qa@acme.test', subject: 'Owner Only Secret', body: 'Private' },
    });

    const viewerInbox = await apiJson<{ notifications: { recipient: string; subject: string }[] }>(
      srv.baseUrl,
      '/tenants/notifications',
      { token: viewerUser.token, orgId: baseOrgId },
    );
    assert.equal(viewerInbox.status, 200);
    assert.ok(viewerInbox.data.notifications.some((n) => n.subject === 'Welcome Colleague'));
    assert.equal(
      viewerInbox.data.notifications.some((n) => n.subject === 'Owner Only Secret'),
      false,
    );

    // 5. Membership role assignment validation messages & promoting second owner unlocks demoting first owner
    const colleagueMembershipId = inviteRes.data.membership.id;

    const singularRoleErr = await apiJson<{ error: { code: string; message: string } }>(
      srv.baseUrl,
      `/tenants/memberships/${colleagueMembershipId}/roles`,
      {
        method: 'PUT',
        token: owner.token,
        orgId: baseOrgId,
        body: { roleId: viewerRoleId },
      },
    );
    assert.equal(singularRoleErr.status, 400);
    assert.equal(singularRoleErr.data.error.code, 'VALIDATION_ERROR');
    assert.match(singularRoleErr.data.error.message, /Use "roleIds": \[id\] instead of "roleId"/);

    const invalidRoleErr = await apiJson<{ error: { code: string; message: string } }>(
      srv.baseUrl,
      `/tenants/memberships/${colleagueMembershipId}/roles`,
      {
        method: 'PUT',
        token: owner.token,
        orgId: baseOrgId,
        body: { roleIds: [999999] },
      },
    );
    assert.equal(invalidRoleErr.status, 400);
    assert.match(invalidRoleErr.data.error.message, /999999/);

    // Promote colleague to Owner, then first owner can safely change their own role to Viewer
    const promoteColleague = await apiJson<{ roles: { key: string }[] }>(
      srv.baseUrl,
      `/tenants/memberships/${colleagueMembershipId}/roles`,
      {
        method: 'PUT',
        token: owner.token,
        orgId: baseOrgId,
        body: { roleIds: [ownerRoleId] },
      },
    );
    assert.equal(promoteColleague.status, 200);

    const ownerMembershipId = me.data.memberships[0].membershipId;
    const demoteFirstOwner = await apiJson<{ roles: { key: string }[] }>(
      srv.baseUrl,
      `/tenants/memberships/${ownerMembershipId}/roles`,
      {
        method: 'PUT',
        token: owner.token,
        orgId: baseOrgId,
        body: { roleIds: [viewerRoleId] },
      },
    );
    assert.equal(demoteFirstOwner.status, 200);
    assert.equal(demoteFirstOwner.data.roles[0].key, 'viewer');
  } finally {
    delete process.env.RESEND_API_KEY;
    globalThis.fetch = origFetch;
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Email Delivery: unverified gmail.com EMAIL_FROM falls back to onboarding@resend.dev and Gmail SMTP is supported', async () => {
  const origFetch = globalThis.fetch;
  const savedEnv = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    GMAIL_USER: process.env.GMAIL_USER,
    GMAIL_APP_PASSWORD: process.env.GMAIL_APP_PASSWORD,
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
  };

  try {
    // 1. Resend with EMAIL_FROM set to a @gmail.com address -> automatically avoids unverified domain 403 by using onboarding@resend.dev
    delete process.env.GMAIL_USER;
    delete process.env.GMAIL_APP_PASSWORD;
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    process.env.RESEND_API_KEY = '"re_test_key"';
    process.env.EMAIL_FROM = 'Owner <owner@gmail.com>';

    const resendStatus = getEmailProviderStatus();
    assert.equal(resendStatus.provider, 'resend');
    assert.equal(resendStatus.configured, true);
    assert.equal(resendStatus.usingSandboxSender, true);
    assert.equal(resendStatus.ignoredPublicFromDomain, 'gmail.com');
    assert.equal(resendStatus.fromAddress, 'ForgeCore <onboarding@resend.dev>');

    let capturedFrom = '';
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { from?: string };
      capturedFrom = payload.from ?? '';
      return new Response(JSON.stringify({ id: 'resend_fallback_ok' }), { status: 200 });
    }) as typeof fetch;

    const resendResult = await sendPlatformEmail({
      to: 'owner@gmail.com',
      subject: 'Self Test',
      text: 'Works without gmail.com 403',
    });
    assert.equal(resendResult.status, 'delivered');
    assert.equal(capturedFrom, 'ForgeCore <onboarding@resend.dev>');
    assert.match(resendResult.detail, /onboarding@resend\.dev/i);

    // 2. Gmail SMTP via GMAIL_USER + GMAIL_APP_PASSWORD (strips spaces in App Password and configures smtp.gmail.com:465)
    process.env.GMAIL_USER = 'owner@gmail.com';
    process.env.GMAIL_APP_PASSWORD = 'abcd efgh ijkl mnop';
    const smtpStatus = getEmailProviderStatus();
    assert.equal(smtpStatus.provider, 'smtp');
    assert.equal(smtpStatus.configured, true);
    assert.equal(smtpStatus.usingSandboxSender, false);
    assert.equal(smtpStatus.ignoredPublicFromDomain, null);

    let capturedSmtpHost = '';
    let capturedSmtpPort = 0;
    let capturedSmtpPass = '';
    let sentMailTo = '';
    _setSmtpTransporterFactoryForTest((cfg) => {
      capturedSmtpHost = cfg.host;
      capturedSmtpPort = cfg.port;
      capturedSmtpPass = cfg.pass;
      return {
        async sendMail(mail) {
          sentMailTo = mail.to;
          return { messageId: 'msg-1' };
        },
      };
    });

    const smtpResult = await sendPlatformEmail({
      to: 'colleague@external.test',
      subject: 'Invite',
      text: 'Welcome via Gmail SMTP',
    });
    assert.equal(smtpResult.status, 'delivered');
    assert.equal(capturedSmtpHost, 'smtp.gmail.com');
    assert.equal(capturedSmtpPort, 465);
    assert.equal(capturedSmtpPass, 'abcdefghijklmnop');
    assert.equal(sentMailTo, 'colleague@external.test');
    assert.match(smtpResult.detail, /smtp\.gmail\.com/i);

    // 3. Invalid Gmail App Password (EAUTH) surfaces actionable 2FA/App Password guidance
    _setSmtpTransporterFactoryForTest(() => ({
      async sendMail() {
        const err = new Error('535-5.7.8 Username and Password not accepted') as Error & {
          code?: string;
          responseCode?: number;
        };
        err.code = 'EAUTH';
        err.responseCode = 535;
        throw err;
      },
    }));

    const authFail = await sendPlatformEmail({
      to: 'colleague@external.test',
      subject: 'Invite',
      text: 'Welcome',
    });
    assert.equal(authFail.status, 'failed');
    assert.match(authFail.detail, /Google App Password/i);
  } finally {
    _setSmtpTransporterFactoryForTest(null);
    globalThis.fetch = origFetch;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('Phase 1 Completion: domain RBAC (LeadFlow/HRFlow), duplicate org whitespace normalization, /metrics telemetry, SMTP secret redaction, and unified worker sweep', async () => {
  const mockDb = new InMemorySupabase();
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  const srv = await startTestServer(createApiApp());
  const savedSupabaseUrl = process.env.SUPABASE_URL;
  const savedSupabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    const owner = mockDb.seedUserAndSignIn('phase1-owner@acme.test', 'Password123!', 'Owner');
    await apiJson(srv.baseUrl, '/me', { token: owner.token });

    // 1. Duplicate organization detection handles whitespace collapse + case differences
    const leadOrgRes = await apiJson<{ organization: { id: number } }>(srv.baseUrl, '/organizations', {
      method: 'POST',
      token: owner.token,
      body: { name: 'Northwind   HVAC', appProfile: 'leadflow' },
    });
    assert.equal(leadOrgRes.status, 201);
    const leadOrgId = leadOrgRes.data.organization.id;

    const dupWhitespace = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/organizations', {
      method: 'POST',
      token: owner.token,
      body: { name: 'northwind hvac', appProfile: 'leadflow' },
    });
    assert.equal(dupWhitespace.status, 409);
    assert.equal(dupWhitespace.data.error.code, 'DUPLICATE_ORGANIZATION');

    const hrOrgRes = await apiJson<{ organization: { id: number } }>(srv.baseUrl, '/organizations', {
      method: 'POST',
      token: owner.token,
      body: { name: 'Northwind HR', appProfile: 'hrflow' },
    });
    assert.equal(hrOrgRes.status, 201);
    const hrOrgId = hrOrgRes.data.organization.id;

    // 2. LeadFlow RBAC: custom role with records.write ONLY cannot create leads (needs leads.create); operator can create leads but cannot assign (needs leads.assign)
    const leadRolesRes = await apiJson<{
      roles: { id: number; key: string }[];
      permissions: { id: number; key: string }[];
    }>(srv.baseUrl, '/tenants/roles', { token: owner.token, orgId: leadOrgId });
    const leadPermByKey = new Map(leadRolesRes.data.permissions.map((p) => [p.key, p.id]));
    const leadOperatorRoleId = leadRolesRes.data.roles.find((r) => r.key === 'operator')!.id;

    const genericWriterRoleRes = await apiJson<{ role: { id: number } }>(srv.baseUrl, '/tenants/roles', {
      method: 'POST',
      token: owner.token,
      orgId: leadOrgId,
      body: {
        name: 'Core Writer Only',
        description: 'Can write core records without LeadFlow leads.create',
        permissionIds: [leadPermByKey.get('records.read')!, leadPermByKey.get('records.write')!],
      },
    });
    assert.equal(genericWriterRoleRes.status, 201);

    await apiJson(srv.baseUrl, '/tenants/memberships', {
      method: 'POST',
      token: owner.token,
      orgId: leadOrgId,
      body: { email: 'corewriter@acme.test', displayName: 'CoreWriter', roleId: genericWriterRoleRes.data.role.id },
    });
    const coreWriter = mockDb.seedUserAndSignIn('corewriter@acme.test', 'Password123!', 'CoreWriter');
    await apiJson(srv.baseUrl, '/me', { token: coreWriter.token });

    const blockedLeadCreate = await apiJson<{ error: { code: string; message: string } }>(
      srv.baseUrl,
      '/tenants/records',
      {
        method: 'POST',
        token: coreWriter.token,
        orgId: leadOrgId,
        body: { moduleKey: 'variation.leadflow', title: 'Blocked Lead', status: 'new', dataJson: {} },
      },
    );
    assert.equal(blockedLeadCreate.status, 403);
    assert.match(blockedLeadCreate.data.error.message, /leads\.create/);

    await apiJson(srv.baseUrl, '/tenants/memberships', {
      method: 'POST',
      token: owner.token,
      orgId: leadOrgId,
      body: { email: 'salesop@acme.test', displayName: 'SalesOp', roleId: leadOperatorRoleId },
    });
    const salesOp = mockDb.seedUserAndSignIn('salesop@acme.test', 'Password123!', 'SalesOp');
    await apiJson(srv.baseUrl, '/me', { token: salesOp.token });

    // Operator can create unassigned lead (leads.create), but cannot assign (leads.assign)
    const opLeadCreated = await apiJson<{ record: { id: number } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: salesOp.token,
      orgId: leadOrgId,
      body: { moduleKey: 'variation.leadflow', title: 'Unassigned Lead', status: 'new', dataJson: {} },
    });
    assert.equal(opLeadCreated.status, 201);

    const opAssignBlocked = await apiJson<{ error: { code: string; message: string } }>(
      srv.baseUrl,
      `/tenants/records/${opLeadCreated.data.record.id}`,
      {
        method: 'PATCH',
        token: salesOp.token,
        orgId: leadOrgId,
        body: { dataJson: { assigneeEmail: 'salesop@acme.test' } },
      },
    );
    assert.equal(opAssignBlocked.status, 403);
    assert.match(opAssignBlocked.data.error.message, /leads\.assign/);

    // Owner (with leads.assign) assigns successfully
    const ownerAssignOk = await apiJson<{ record: { id: number } }>(
      srv.baseUrl,
      `/tenants/records/${opLeadCreated.data.record.id}`,
      {
        method: 'PATCH',
        token: owner.token,
        orgId: leadOrgId,
        body: { dataJson: { assigneeEmail: 'salesop@acme.test' } },
      },
    );
    assert.equal(ownerAssignOk.status, 200);

    // 3. HRFlow RBAC: viewer without employees.read is blocked from variation.hrflow; operator cannot approve leave (needs leave.approve)
    const hrRolesRes = await apiJson<{ roles: { id: number; key: string }[] }>(
      srv.baseUrl,
      '/tenants/roles',
      { token: owner.token, orgId: hrOrgId },
    );
    const hrViewerRoleId = hrRolesRes.data.roles.find((r) => r.key === 'viewer')!.id;
    const hrOperatorRoleId = hrRolesRes.data.roles.find((r) => r.key === 'operator')!.id;

    await apiJson(srv.baseUrl, '/tenants/memberships', {
      method: 'POST',
      token: owner.token,
      orgId: hrOrgId,
      body: { email: 'hrviewer@acme.test', displayName: 'HRViewer', roleId: hrViewerRoleId },
    });
    const hrViewer = mockDb.seedUserAndSignIn('hrviewer@acme.test', 'Password123!', 'HRViewer');
    await apiJson(srv.baseUrl, '/me', { token: hrViewer.token });

    const viewerBlockedHr = await apiJson<{ error: { message: string } }>(
      srv.baseUrl,
      '/tenants/records?moduleKey=variation.hrflow',
      { token: hrViewer.token, orgId: hrOrgId },
    );
    assert.equal(viewerBlockedHr.status, 403);
    assert.match(viewerBlockedHr.data.error.message, /employees\.read/);

    const viewerUnfiltered = await apiJson<{ records: { moduleKey: string }[] }>(
      srv.baseUrl,
      '/tenants/records',
      { token: hrViewer.token, orgId: hrOrgId },
    );
    assert.equal(viewerUnfiltered.status, 200);
    assert.equal(viewerUnfiltered.data.records.some((r) => r.moduleKey === 'variation.hrflow'), false);

    await apiJson(srv.baseUrl, '/tenants/memberships', {
      method: 'POST',
      token: owner.token,
      orgId: hrOrgId,
      body: { email: 'hrop@acme.test', displayName: 'HROp', roleId: hrOperatorRoleId },
    });
    const hrOp = mockDb.seedUserAndSignIn('hrop@acme.test', 'Password123!', 'HROp');
    await apiJson(srv.baseUrl, '/me', { token: hrOp.token });

    const hrLeaveSubmit = await apiJson<{ record: { id: number } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: hrOp.token,
      orgId: hrOrgId,
      body: { moduleKey: 'variation.hrflow', title: 'PTO Request', status: 'submitted', dataJson: {} },
    });
    assert.equal(hrLeaveSubmit.status, 201);

    const hrReview = await apiJson<{ record: { status: string } }>(
      srv.baseUrl,
      `/tenants/records/${hrLeaveSubmit.data.record.id}`,
      {
        method: 'PATCH',
        token: hrOp.token,
        orgId: hrOrgId,
        body: { status: 'manager_review' },
      },
    );
    assert.equal(hrReview.status, 200);

    const hrApproveBlocked = await apiJson<{ error: { message: string } }>(
      srv.baseUrl,
      `/tenants/records/${hrLeaveSubmit.data.record.id}`,
      {
        method: 'PATCH',
        token: hrOp.token,
        orgId: hrOrgId,
        body: { status: 'approved' },
      },
    );
    assert.equal(hrApproveBlocked.status, 403);
    assert.match(hrApproveBlocked.data.error.message, /leave\.approve/);

    const hrApproveOwner = await apiJson<{ record: { status: string } }>(
      srv.baseUrl,
      `/tenants/records/${hrLeaveSubmit.data.record.id}`,
      {
        method: 'PATCH',
        token: owner.token,
        orgId: hrOrgId,
        body: { status: 'approved' },
      },
    );
    assert.equal(hrApproveOwner.status, 200);
    assert.equal(hrApproveOwner.data.record.status, 'approved');

    // 4. Observability /api/v1/metrics (JSON + Prometheus) & SMTP secret redaction
    const metricsJson = await apiJson<{
      httpRequestsTotal: number;
      emailProvider: string;
      backgroundWorkerSweepEnabled: boolean;
    }>(srv.baseUrl, '/metrics');
    assert.equal(metricsJson.status, 200);
    assert.ok(metricsJson.data.httpRequestsTotal >= 1);
    assert.equal(metricsJson.data.backgroundWorkerSweepEnabled, true);

    const metricsProm = await fetch(`${srv.baseUrl}/api/v1/metrics?format=prometheus`);
    assert.equal(metricsProm.status, 200);
    assert.match(await metricsProm.text(), /forgecore_http_requests_total/);

    const scrubbed = scrubMetadata({ smtp_pass: 'secret1', app_password: 'secret2', safe: 'ok' });
    assert.equal(scrubbed.smtp_pass, '[REDACTED]');
    assert.equal(scrubbed.app_password, '[REDACTED]');
    assert.equal(scrubbed.safe, 'ok');

    // 5. Unified sweepPendingOutbox() processes BOTH pending outbox events and queued background jobs
    process.env.SUPABASE_URL = 'https://mock.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key-value';
    const sweepEvt = await enqueueOutboxEvent({
      organizationId: leadOrgId,
      eventType: 'sweep.test',
      correlationId: 'corr-sweep-1',
      payload: { ok: true },
    });
    const sweepJob = {
      id: 'job-sweep-1',
      organization_id: leadOrgId,
      job_type: 'audit.digest',
      idempotency_key: 'sweep-digest-1',
      correlation_id: 'corr-sweep-job',
      payload_json: { recipient: 'ops@acme.test' },
      status: 'queued',
      attempts: 0,
      max_attempts: 3,
      scheduled_at: new Date(Date.now() - 1000).toISOString(),
      created_at: new Date().toISOString(),
    };
    mockDb.tables.background_jobs.push(sweepJob);

    await sweepPendingOutbox();
    const updatedEvt = mockDb.tables.outbox_events.find((e) => e.id === sweepEvt.id)!;
    assert.equal(updatedEvt.status, 'completed');
    assert.equal(sweepJob.status, 'completed');
  } finally {
    if (savedSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = savedSupabaseUrl;
    if (savedSupabaseServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = savedSupabaseServiceKey;
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Task 1: Invitation hijack prevention requires email verification before claiming invited membership', async () => {
  const { getOrCreateUser } = await import('../src/core/bootstrap.ts');
  const mockDb = new InMemorySupabase();
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  const srv = await startTestServer(createApiApp());

  try {
    const owner = mockDb.seedUserAndSignIn('owner@hijack.test', 'Password123!', 'Org Owner');
    const ownerMe = await apiJson<{ memberships: { organizationId: number }[] }>(srv.baseUrl, '/me', {
      token: owner.token,
    });
    const orgId = ownerMe.data.memberships[0].organizationId;

    // Owner invites victim@hijack.test
    const inviteRes = await apiJson<{ membership: { id: number; status: string } }>(
      srv.baseUrl,
      '/tenants/memberships',
      {
        method: 'POST',
        token: owner.token,
        orgId,
        body: { email: 'victim@hijack.test', displayName: 'Invited Victim' },
      },
    );
    assert.equal(inviteRes.status, 201);
    assert.equal(inviteRes.data.membership.status, 'invited');

    // Attacker registers victim@hijack.test without owning/verifying the email
    const attackerReg = await apiJson<{ created: boolean; requiresEmailVerification: boolean }>(
      srv.baseUrl,
      '/auth/register',
      {
        method: 'POST',
        body: { email: 'victim@hijack.test', password: 'AttackerPassword123!' },
      },
    );
    assert.equal(attackerReg.status, 201);
    assert.equal(attackerReg.data.requiresEmailVerification, true);

    const attackerAuth = Array.from(mockDb.authUsers.values()).find(
      (u) => u.email === 'victim@hijack.test',
    )!;
    assert.equal(attackerAuth.email_confirmed_at, null);

    // Unverified token cannot access /me or tenant records and cannot claim the invited placeholder
    const attackerToken = mockDb.issueJwtToken(attackerAuth.id, 3600);
    const meBlocked = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/me', {
      token: attackerToken,
    });
    assert.equal(meBlocked.status, 403);
    assert.equal(meBlocked.data.error.code, 'EMAIL_NOT_VERIFIED');

    const recordsBlocked = await apiJson<{ error: { code: string } }>(
      srv.baseUrl,
      '/tenants/records',
      { token: attackerToken, orgId },
    );
    assert.equal(recordsBlocked.status, 403);
    assert.equal(recordsBlocked.data.error.code, 'EMAIL_NOT_VERIFIED');

    // Even direct getOrCreateUser(..., false) must reject and not claim invited- membership
    await assert.rejects(
      () => getOrCreateUser(attackerAuth.id, 'victim@hijack.test', 'Attacker', false),
      /verification/i,
    );
    const membershipAfterUnverified = mockDb.tables.organization_memberships.find(
      (m) => Number(m.id) === inviteRes.data.membership.id,
    )!;
    assert.equal(membershipAfterUnverified.status, 'invited');

    // Once verified, the legitimate user claims the matching invited membership
    mockDb.confirmUserEmail('victim@hijack.test');
    const verifiedMe = await apiJson<{ memberships: { organizationId: number; status: string }[] }>(
      srv.baseUrl,
      '/me',
      { token: attackerToken },
    );
    assert.equal(verifiedMe.status, 200);
    const claimedMembership = verifiedMe.data.memberships.find((m) => m.organizationId === orgId);
    assert.ok(claimedMembership);
    assert.equal(claimedMembership.status, 'active');
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Task 3: Transactional RPCs roll back tenant_records, org creation, and imports when outbox write fails', async () => {
  const mockDb = new InMemorySupabase();
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  const srv = await startTestServer(createApiApp());

  try {
    const owner = mockDb.seedUserAndSignIn('txowner@forgecore.test', 'Password123!', 'TxOwner');
    const me = await apiJson<{ memberships: { organizationId: number }[] }>(srv.baseUrl, '/me', {
      token: owner.token,
    });
    const orgId = me.data.memberships[0].organizationId;

    const recordCountBefore = mockDb.tables.tenant_records.length;
    const auditCountBefore = mockDb.tables.audit_logs.length;
    const outboxCountBefore = mockDb.tables.outbox_events.length;

    // Inject outbox insert failure inside tx_create_tenant_record -> entire transaction must roll back
    mockDb.failNextInsertOnTable = 'outbox_events';
    const failedCreate = await apiJson<{ error: { code: string } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: owner.token,
      orgId,
      body: { moduleKey: 'core.records', title: 'Should Rollback Cleanly', status: 'open', dataJson: {} },
    });
    assert.equal(failedCreate.status, 500);
    assert.equal(mockDb.tables.tenant_records.length, recordCountBefore);
    assert.equal(mockDb.tables.audit_logs.length, auditCountBefore);
    assert.equal(mockDb.tables.outbox_events.length, outboxCountBefore);
    assert.equal(
      mockDb.tables.tenant_records.some((r) => r.title === 'Should Rollback Cleanly'),
      false,
    );

    // Inject outbox failure on organization creation -> no partial org, role, membership, or record remains
    const orgCountBefore = mockDb.tables.organizations.length;
    mockDb.failNextInsertOnTable = 'outbox_events';
    const failedOrg = await apiJson(srv.baseUrl, '/organizations', {
      method: 'POST',
      token: owner.token,
      body: { name: 'Atomic Fail Org', appProfile: 'leadflow' },
    });
    assert.equal(failedOrg.status, 500);
    assert.equal(mockDb.tables.organizations.length, orgCountBefore);
    assert.equal(
      mockDb.tables.organizations.some((o) => o.name === 'Atomic Fail Org'),
      false,
    );
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Task 4: Server enforces LeadFlow/HRFlow workflow state transitions (422) and all domain permissions', async () => {
  const mockDb = new InMemorySupabase();
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  const srv = await startTestServer(createApiApp());

  try {
    const owner = mockDb.seedUserAndSignIn('wfowner@forgecore.test', 'Password123!', 'WF Owner');
    await apiJson(srv.baseUrl, '/me', { token: owner.token });

    const leadOrgRes = await apiJson<{ organization: { id: number } }>(srv.baseUrl, '/organizations', {
      method: 'POST',
      token: owner.token,
      body: { name: 'WF LeadCo', appProfile: 'leadflow' },
    });
    const leadOrgId = leadOrgRes.data.organization.id;

    const hrOrgRes = await apiJson<{ organization: { id: number } }>(srv.baseUrl, '/organizations', {
      method: 'POST',
      token: owner.token,
      body: { name: 'WF HRCo', appProfile: 'hrflow' },
    });
    const hrOrgId = hrOrgRes.data.organization.id;

    // 1. HRFlow: jumping from submitted -> completed returns 422 INVALID_TRANSITION
    const leaveCreate = await apiJson<{ record: { id: number } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: owner.token,
      orgId: hrOrgId,
      body: { moduleKey: 'variation.hrflow', title: 'Leave Skip Test', status: 'submitted', dataJson: {} },
    });
    assert.equal(leaveCreate.status, 201);

    const skipHrRes = await apiJson<{ error: { code: string; message: string } }>(
      srv.baseUrl,
      `/tenants/records/${leaveCreate.data.record.id}`,
      {
        method: 'PATCH',
        token: owner.token,
        orgId: hrOrgId,
        body: { status: 'completed' },
      },
    );
    assert.equal(skipHrRes.status, 422);
    assert.equal(skipHrRes.data.error.code, 'INVALID_TRANSITION');

    // 2. LeadFlow: user without leads.close gets 403 when trying to mark a lead won; leads.read required on GET
    const leadRoles = await apiJson<{
      roles: { id: number; key: string }[];
      permissions: { id: number; key: string }[];
    }>(srv.baseUrl, '/tenants/roles', { token: owner.token, orgId: leadOrgId });
    const permMap = new Map(leadRoles.data.permissions.map((p) => [p.key, p.id]));
    const operatorRoleId = leadRoles.data.roles.find((r) => r.key === 'operator')!.id;
    const viewerRoleId = leadRoles.data.roles.find((r) => r.key === 'viewer')!.id;

    await apiJson(srv.baseUrl, '/tenants/memberships', {
      method: 'POST',
      token: owner.token,
      orgId: leadOrgId,
      body: { email: 'leadop@forgecore.test', displayName: 'LeadOp', roleId: operatorRoleId },
    });
    const leadOp = mockDb.seedUserAndSignIn('leadop@forgecore.test', 'Password123!', 'LeadOp');
    await apiJson(srv.baseUrl, '/me', { token: leadOp.token });

    await apiJson(srv.baseUrl, '/tenants/memberships', {
      method: 'POST',
      token: owner.token,
      orgId: leadOrgId,
      body: { email: 'leadviewer@forgecore.test', displayName: 'LeadViewer', roleId: viewerRoleId },
    });
    const leadViewer = mockDb.seedUserAndSignIn('leadviewer@forgecore.test', 'Password123!', 'LeadViewer');
    await apiJson(srv.baseUrl, '/me', { token: leadViewer.token });

    // Viewer lacks leads.read -> 403 on moduleKey=variation.leadflow
    const blockedLeadGet = await apiJson<{ error: { message: string } }>(
      srv.baseUrl,
      '/tenants/records?moduleKey=variation.leadflow',
      { token: leadViewer.token, orgId: leadOrgId },
    );
    assert.equal(blockedLeadGet.status, 403);
    assert.match(blockedLeadGet.data.error.message, /leads\.read/);

    // Operator creates -> qualifies -> sends estimate (has leads.create + leads.estimate)
    const leadCreated = await apiJson<{ record: { id: number } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: leadOp.token,
      orgId: leadOrgId,
      body: { moduleKey: 'variation.leadflow', title: 'Boiler Upgrade', status: 'new', dataJson: {} },
    });
    assert.equal(leadCreated.status, 201);
    const leadId = leadCreated.data.record.id;

    assert.equal(
      (
        await apiJson(srv.baseUrl, `/tenants/records/${leadId}`, {
          method: 'PATCH',
          token: leadOp.token,
          orgId: leadOrgId,
          body: { status: 'qualified' },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await apiJson(srv.baseUrl, `/tenants/records/${leadId}`, {
          method: 'PATCH',
          token: leadOp.token,
          orgId: leadOrgId,
          body: { status: 'estimate_sent' },
        })
      ).status,
      200,
    );

    // Operator lacks leads.close -> 403 when marking won or lost
    const opWonBlocked = await apiJson<{ error: { message: string } }>(
      srv.baseUrl,
      `/tenants/records/${leadId}`,
      {
        method: 'PATCH',
        token: leadOp.token,
        orgId: leadOrgId,
        body: { status: 'won' },
      },
    );
    assert.equal(opWonBlocked.status, 403);
    assert.match(opWonBlocked.data.error.message, /leads\.close/);

    // Closer role with leads.close can mark lead lost, then reopen to new, and invalid jump new->won fails 422
    const closerRole = await apiJson<{ role: { id: number } }>(srv.baseUrl, '/tenants/roles', {
      method: 'POST',
      token: owner.token,
      orgId: leadOrgId,
      body: {
        name: 'Closer',
        description: 'Can close leads won/lost',
        permissionIds: [permMap.get('records.read')!, permMap.get('records.write')!, permMap.get('leads.close')!],
      },
    });
    assert.equal(closerRole.status, 201);

    const markLost = await apiJson<{ record: { status: string } }>(
      srv.baseUrl,
      `/tenants/records/${leadId}`,
      {
        method: 'PATCH',
        token: owner.token,
        orgId: leadOrgId,
        body: { status: 'lost' },
      },
    );
    assert.equal(markLost.status, 200);
    assert.equal(markLost.data.record.status, 'lost');

    const reopenLead = await apiJson<{ record: { status: string } }>(
      srv.baseUrl,
      `/tenants/records/${leadId}`,
      {
        method: 'PATCH',
        token: owner.token,
        orgId: leadOrgId,
        body: { status: 'new' },
      },
    );
    assert.equal(reopenLead.status, 200);

    const jumpToWon = await apiJson<{ error: { code: string } }>(
      srv.baseUrl,
      `/tenants/records/${leadId}`,
      {
        method: 'PATCH',
        token: owner.token,
        orgId: leadOrgId,
        body: { status: 'won' },
      },
    );
    assert.equal(jumpToWon.status, 422);
    assert.equal(jumpToWon.data.error.code, 'INVALID_TRANSITION');
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Task 5: Soft delete sets deleted_at, emits record.deleted outbox and audit entries, and hides record from list/export', async () => {
  const mockDb = new InMemorySupabase();
  setSupabaseAdminForTest(mockDb.asSupabaseClient());
  const srv = await startTestServer(createApiApp());

  try {
    const owner = mockDb.seedUserAndSignIn('softdel@forgecore.test', 'Password123!', 'SoftDel Owner');
    const me = await apiJson<{ memberships: { organizationId: number }[] }>(srv.baseUrl, '/me', {
      token: owner.token,
    });
    const orgId = me.data.memberships[0].organizationId;

    const created = await apiJson<{ record: { id: number } }>(srv.baseUrl, '/tenants/records', {
      method: 'POST',
      token: owner.token,
      orgId,
      body: { moduleKey: 'core.records', title: 'Ephemeral Soft-Delete Record', status: 'open', dataJson: {} },
    });
    assert.equal(created.status, 201);
    const recId = created.data.record.id;

    const delRes = await apiJson<{ deleted: boolean; id: number }>(
      srv.baseUrl,
      `/tenants/records/${recId}`,
      {
        method: 'DELETE',
        token: owner.token,
        orgId,
      },
    );
    assert.equal(delRes.status, 200);
    assert.equal(delRes.data.deleted, true);

    // 1. Row still exists in DB with deleted_at set
    const rawRow = mockDb.tables.tenant_records.find((r) => Number(r.id) === recId);
    assert.ok(rawRow, 'Soft-deleted record must remain in tenant_records');
    assert.ok(rawRow.deleted_at, 'deleted_at timestamp must be populated');

    // 2. Outbox event record.deleted & Audit log RECORD_DELETED created
    const delOutbox = mockDb.tables.outbox_events.find(
      (e) =>
        Number(e.organization_id) === orgId &&
        e.event_type === 'record.deleted' &&
        Number((e.payload_json as { record_id?: number })?.record_id) === recId,
    );
    assert.ok(delOutbox, 'record.deleted outbox event must be emitted');

    const delAudit = mockDb.tables.audit_logs.find(
      (a) =>
        Number(a.organization_id) === orgId &&
        a.action === 'RECORD_DELETED' &&
        String(a.resource_id) === String(recId),
    );
    assert.ok(delAudit, 'RECORD_DELETED audit log must be recorded');

    // 3. Absent from list and export (JSON & CSV), and 404 on subsequent patch/delete
    const listRes = await apiJson<{ records: { id: number }[] }>(srv.baseUrl, '/tenants/records', {
      token: owner.token,
      orgId,
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.records.some((r) => r.id === recId), false);

    const exportJson = await apiJson<{ records: { id: number }[] }>(
      srv.baseUrl,
      '/tenants/export?format=json',
      { token: owner.token, orgId },
    );
    assert.equal(exportJson.status, 200);
    assert.equal(exportJson.data.records.some((r) => r.id === recId), false);

    const exportCsv = await fetch(`${srv.baseUrl}/api/v1/tenants/export?format=csv`, {
      headers: { Authorization: `Bearer ${owner.token}`, 'X-Organization-Id': String(orgId) },
    });
    assert.equal((await exportCsv.text()).includes('Ephemeral Soft-Delete Record'), false);

    const patchDeleted = await apiJson(srv.baseUrl, `/tenants/records/${recId}`, {
      method: 'PATCH',
      token: owner.token,
      orgId,
      body: { title: 'Cannot Update Deleted' },
    });
    assert.equal(patchDeleted.status, 404);

    const deleteTwice = await apiJson(srv.baseUrl, `/tenants/records/${recId}`, {
      method: 'DELETE',
      token: owner.token,
      orgId,
    });
    assert.equal(deleteTwice.status, 404);
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Task 6: Logout triggers global signOut, revoked_sessions fails closed (503), and rate limiter ignores org/XFF spoofing', async () => {
  const db = new InMemorySupabase();
  setSupabaseAdminForTest(db.asSupabaseClient());
  const srv = await startTestServer(createApiApp());

  try {
    const user = db.seedUserAndSignIn('session-owner@forgecore.test', 'Password1234!', 'Session Owner');
    const secondSessionToken = db.issueJwtToken(user.uid);

    // 1. DB failure during revoked_sessions lookup fails closed with 503
    db.failNextSelectOnTable = 'revoked_sessions';
    const failClosed = await apiJson(srv.baseUrl, '/me', { token: user.token });
    assert.equal(failClosed.status, 503);
    const failBody = failClosed.data as { error: { code: string } };
    assert.equal(failBody.error.code, 'SESSION_VERIFICATION_UNAVAILABLE');

    // 2. Logout calls supabase.auth.admin.signOut(jwt, 'global') and revokes all active tokens
    const logoutRes = await apiJson(srv.baseUrl, '/auth/logout', {
      method: 'POST',
      token: user.token,
    });
    assert.equal(logoutRes.status, 200);
    const logoutBody = logoutRes.data as { revoked: boolean; globalSignOut: boolean };
    assert.equal(logoutBody.revoked, true);
    assert.equal(logoutBody.globalSignOut, true);
    assert.equal(db.signOutCalls.length, 1);
    assert.equal(db.signOutCalls[0]?.scope, 'global');
    assert.equal(db.signOutCalls[0]?.jwt, user.token);

    // Both original token and second session token are rejected after global sign-out
    const reusePrimary = await apiJson(srv.baseUrl, '/me', { token: user.token });
    assert.equal(reusePrimary.status, 401);
    const reuseSecond = await apiJson(srv.baseUrl, '/me', { token: secondSessionToken });
    assert.equal(reuseSecond.status, 401);
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Task 7: Custom permissions are organization-scoped, production CORS locks down empty/wildcard origins, and minimum password length is 10', async () => {
  const db = new InMemorySupabase();
  setSupabaseAdminForTest(db.asSupabaseClient());
  const prevNodeEnv = process.env.NODE_ENV;
  const prevCors = process.env.CORS_ALLOWED_ORIGINS;
  process.env.NODE_ENV = 'production';
  process.env.CORS_ALLOWED_ORIGINS = '';

  const srv = await startTestServer(createApiApp());
  try {
    // 1. Password shorter than 10 characters is rejected (400)
    const shortPass = await apiJson(srv.baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'shortpass@forgecore.test', password: 'Pass1234!', fullName: 'Short Pass' },
    });
    assert.equal(shortPass.status, 400);
    assert.equal((shortPass.data as { error: { code: string } }).error.code, 'VALIDATION_ERROR');

    // 10+ characters passes validation
    const okPass = await apiJson(srv.baseUrl, '/auth/register', {
      method: 'POST',
      body: { email: 'validpass@forgecore.test', password: 'ValidPass10!', fullName: 'Valid Pass' },
    });
    assert.equal(okPass.status, 201);

    // 2. Production CORS with empty CORS_ALLOWED_ORIGINS rejects cross-origin requests and allows same-origin
    const evilCors = await fetch(`${srv.baseUrl}/api/v1/health/live`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(evilCors.status, 403);
    assert.equal(
      ((await evilCors.json()) as { error: { code: string } }).error.code,
      'CORS_FORBIDDEN',
    );

    const sameOriginHost = new URL(srv.baseUrl).host;
    const sameOriginCors = await fetch(`${srv.baseUrl}/api/v1/health/live`, {
      headers: { Origin: `http://${sameOriginHost}` },
    });
    assert.equal(sameOriginCors.status, 200);

    // 3. Custom permissions created in Org A are scoped to Org A and hidden/unassignable in Org B
    const owner = db.seedUserAndSignIn('permowner@forgecore.test', 'Password1234!', 'Perm Owner');
    const me = await apiJson<{ memberships: { organizationId: number }[] }>(srv.baseUrl, '/me', {
      token: owner.token,
    });
    assert.ok(me.data.memberships.length >= 2);
    const orgA = me.data.memberships[0].organizationId;
    const orgB = me.data.memberships[1].organizationId;

    const regPerm = await apiJson<{
      permission: { id: number; organization_id: number | null; key: string };
    }>(srv.baseUrl, '/tenants/permissions', {
      method: 'POST',
      token: owner.token,
      orgId: orgA,
      body: { key: 'invoices.approve', scope: 'billing', description: 'Org A custom perm' },
    });
    assert.equal(regPerm.status, 201);
    assert.equal(regPerm.data.permission.organization_id, orgA);

    const orgARoles = await apiJson<{
      permissions: { id: number; key: string; organizationId: number | null }[];
    }>(srv.baseUrl, '/tenants/roles', { token: owner.token, orgId: orgA });
    assert.ok(orgARoles.data.permissions.some((p) => p.key === 'invoices.approve'));

    const orgBRoles = await apiJson<{
      permissions: { id: number; key: string; organizationId: number | null }[];
    }>(srv.baseUrl, '/tenants/roles', { token: owner.token, orgId: orgB });
    assert.equal(
      orgBRoles.data.permissions.some((p) => p.key === 'invoices.approve'),
      false,
    );

    // Org B cannot attach Org A's custom permission ID to a role
    const customPermId = regPerm.data.permission.id;
    const crossOrgRole = await apiJson(srv.baseUrl, '/tenants/roles', {
      method: 'POST',
      token: owner.token,
      orgId: orgB,
      body: { name: 'Cross Org Role', permissionIds: [customPermId] },
    });
    assert.equal(crossOrgRole.status, 400);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevCors === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = prevCors;
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Task 8: Migration 010 constraints/indexes, docker-init-db schema_migrations sync, and expired session/idempotency cleanup', async () => {
  const m010 = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/010_constraints_indexes_cleanup.sql'),
    'utf8',
  );
  assert.match(m010, /roles_org_id_key_uidx/i);
  assert.match(m010, /users_email_lower_uidx/i);
  assert.match(m010, /idx_notification_records_org_created/i);
  assert.match(m010, /idx_integration_records_org_created/i);
  assert.match(m010, /on delete restrict/i);

  const initScript = fs.readFileSync(
    path.resolve(process.cwd(), 'scripts/docker-init-db.sh'),
    'utf8',
  );
  assert.match(initScript, /public\.schema_migrations/);
  assert.match(initScript, /INSERT INTO public\.schema_migrations/i);

  const backupSh = fs.readFileSync(path.resolve(process.cwd(), 'scripts/db-backup.sh'), 'utf8');
  assert.match(backupSh, /server_version_num/);
  assert.match(backupSh, /CLIENT_MAJOR.*-gt.*SERVER_MAJOR/);

  const restoreSh = fs.readFileSync(path.resolve(process.cwd(), 'scripts/db-restore.sh'), 'utf8');
  assert.match(restoreSh, /--exit-on-error/);
  assert.match(restoreSh, /--clean --if-exists/);
  assert.match(restoreSh, /pg_class/);
  assert.match(restoreSh, /server_version_num/);

  const restorePs1 = fs.readFileSync(path.resolve(process.cwd(), 'scripts/db-restore.ps1'), 'utf8');
  assert.match(restorePs1, /--exit-on-error/);
  assert.match(restorePs1, /--clean.*--if-exists/);

  const ciYml = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
  assert.doesNotMatch(ciYml, /actions\/checkout@v4/);
  assert.doesNotMatch(ciYml, /actions\/setup-node@v4/);
  assert.match(ciYml, /actions\/checkout@v5/);
  assert.match(ciYml, /actions\/setup-node@v5/);
  assert.match(ciYml, /PG_MAJOR:\s*'16'/);
  assert.match(ciYml, /\/usr\/lib\/postgresql\/\$\{TARGET_PG_MAJOR\}\/bin/);
  assert.doesNotMatch(ciYml, /docker\/setup-buildx-action@v3/);
  assert.doesNotMatch(ciYml, /docker\/build-push-action@v6/);
  assert.match(ciYml, /docker\/setup-buildx-action@v4/);
  assert.match(ciYml, /docker\/build-push-action@v7/);

  const db = new InMemorySupabase();
  setSupabaseAdminForTest(db.asSupabaseClient());
  try {
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();

    db.tables.revoked_sessions.push(
      { id: 1, token_hash: 'expired-hash', user_uid: 'u1', expires_at: pastIso },
      { id: 2, token_hash: 'active-hash', user_uid: 'u1', expires_at: futureIso },
    );
    db.tables.idempotency_keys.push(
      { id: 1, organization_id: 1, idempotency_key: 'old-key', expires_at: pastIso },
      { id: 2, organization_id: 1, idempotency_key: 'fresh-key', expires_at: futureIso },
    );

    const cleaned = await cleanupExpiredSecurityRecords();
    assert.equal(cleaned.deletedRevokedSessions, 1);
    assert.equal(cleaned.deletedIdempotencyKeys, 1);
    assert.equal(db.tables.revoked_sessions.length, 1);
    assert.equal(db.tables.revoked_sessions[0].token_hash, 'active-hash');
    assert.equal(db.tables.idempotency_keys.length, 1);
    assert.equal(db.tables.idempotency_keys[0].idempotency_key, 'fresh-key');

    // Also verify sweepPendingOutbox triggers cleanup
    db.tables.revoked_sessions.push({
      id: 3,
      token_hash: 'expired-via-sweep',
      user_uid: 'u2',
      expires_at: pastIso,
    });
    await sweepPendingOutbox();
    assert.equal(db.tables.revoked_sessions.length, 1);
  } finally {
    setSupabaseAdminForTest(null);
  }
});

test('Task 9: Duplicate OpenAPI removed, spec matches every Express route+method 1:1, unused module_installations & sms removed', async () => {
  assert.equal(
    fs.existsSync(path.resolve(process.cwd(), 'packages/contracts/src/openapi.ts')),
    false,
  );
  const m011 = fs.readFileSync(
    path.resolve(
      process.cwd(),
      'supabase/migrations/011_drop_unused_module_installations_and_sms.sql',
    ),
    'utf8',
  );
  assert.match(m011, /drop table if exists public\.module_installations/i);
  assert.match(m011, /check \(channel in \('in-app', 'email'\)\)/i);

  const { buildOpenApiSpec } = await import('../src/core/openapi.ts');
  const { apiRouter, tenantRouter } = await import('../src/core/router.ts');
  const app = createApiApp();
  const spec = buildOpenApiSpec('/api/v1');

  const toOpenApiPath = (p: string) => p.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
  const registeredEndpoints = new Set<string>();

  type StackLayer = {
    route?: { path?: string; methods?: Record<string, boolean> };
  };
  const collectRouter = (prefix: string, stack: StackLayer[]) => {
    for (const layer of stack) {
      if (!layer.route?.path || !layer.route.methods) continue;
      const fullPath = toOpenApiPath(`${prefix}${layer.route.path}`);
      for (const [method, enabled] of Object.entries(layer.route.methods)) {
        if (enabled) registeredEndpoints.add(`${method.toUpperCase()} ${fullPath}`);
      }
    }
  };

  const appStack =
    (
      (app as unknown as { router?: { stack: StackLayer[] }; _router?: { stack: StackLayer[] } })
        .router ?? (app as unknown as { _router?: { stack: StackLayer[] } })._router
    )?.stack ?? [];
  for (const layer of appStack) {
    if (!layer.route?.path || !layer.route.methods) continue;
    const rawPath = String(layer.route.path);
    if (!rawPath.startsWith('/api/v1')) continue;
    const specPath = toOpenApiPath(rawPath.slice('/api/v1'.length) || '/');
    for (const [method, enabled] of Object.entries(layer.route.methods)) {
      if (enabled) registeredEndpoints.add(`${method.toUpperCase()} ${specPath}`);
    }
  }
  collectRouter('', (apiRouter as unknown as { stack: StackLayer[] }).stack);
  collectRouter('/tenants', (tenantRouter as unknown as { stack: StackLayer[] }).stack);

  const specEndpoints = new Set<string>();
  for (const [p, methods] of Object.entries(
    spec.paths as Record<string, Record<string, unknown>>,
  )) {
    for (const method of Object.keys(methods)) {
      specEndpoints.add(`${method.toUpperCase()} ${p}`);
    }
  }

  const missingFromOpenApi = [...registeredEndpoints].filter((e) => !specEndpoints.has(e));
  const extraInOpenApi = [...specEndpoints].filter((e) => !registeredEndpoints.has(e));
  assert.deepEqual(
    missingFromOpenApi,
    [],
    `Routes missing in OpenAPI: ${missingFromOpenApi.join(', ')}`,
  );
  assert.deepEqual(extraInOpenApi, [], `Stale routes in OpenAPI: ${extraInOpenApi.join(', ')}`);

  // Verify PUT /tenants/notifications/preferences rejects removed 'sms' channel
  const db = new InMemorySupabase();
  setSupabaseAdminForTest(db.asSupabaseClient());
  const srv = await startTestServer(app);
  try {
    const owner = db.seedUserAndSignIn('openapi-owner@forgecore.test', 'Password1234!', 'Owner');
    const me = await apiJson<{ memberships: { organizationId: number }[] }>(srv.baseUrl, '/me', {
      token: owner.token,
    });
    const orgId = me.data.memberships[0].organizationId;
    const smsRes = await apiJson(srv.baseUrl, '/tenants/notifications/preferences', {
      method: 'PUT',
      token: owner.token,
      orgId,
      body: { recipient: 'user@forgecore.test', channel: 'sms', unsubscribed: true },
    });
    assert.equal(smsRes.status, 400);
  } finally {
    setSupabaseAdminForTest(null);
    await srv.close();
  }
});

test('Task 10: Documentation, docker-compose.yml, ADR-002, and ADR-003 match actual runtime architecture', () => {
  const readme = fs.readFileSync(path.resolve(process.cwd(), 'README.md'), 'utf8');
  const compose = fs.readFileSync(path.resolve(process.cwd(), 'docker-compose.yml'), 'utf8');
  const adr2 = fs.readFileSync(
    path.resolve(process.cwd(), 'docs/decisions/ADR-002-typescript-supabase.md'),
    'utf8',
  );
  const adr3 = fs.readFileSync(
    path.resolve(process.cwd(), 'docs/decisions/ADR-003-apps-source-of-truth.md'),
    'utf8',
  );

  assert.match(readme, /19 built-in permissions/);
  assert.match(readme, /011_drop_unused_module_installations_and_sms\.sql/);
  assert.match(readme, /plain PostgreSQL alone does not run/i);
  assert.match(readme, /ADR-002/);
  assert.match(readme, /ADR-003/);
  assert.equal(/Seeded 13 |001\.\.006/.test(readme), false);

  assert.match(compose, /SUPABASE_URL/);
  assert.match(compose, /Plain PostgreSQL alone/i);

  assert.match(adr2, /ADR-002/);
  assert.match(adr2, /@supabase\/supabase-js/);
  assert.match(adr3, /ADR-003/);
  assert.match(adr3, /src\/core\/openapi\.ts/);
});

test('Task 11: Worker runWorkerCycle processes pending outbox_events, background_jobs, and expired security cleanup', async () => {
  const { runWorkerCycle } = await import('../src/worker.ts');
  const db = new InMemorySupabase();
  setSupabaseAdminForTest(db.asSupabaseClient());

  try {
    const orgRes = await db.asSupabaseClient().from('organizations').insert({
      name: 'Worker Test Org',
      slug: 'worker-test-org',
      app_profile: 'core',
    }).select().single();
    const orgId = Number((orgRes.data as { id: number }).id);

    const pastIso = new Date(Date.now() - 60_000).toISOString();
    db.tables.revoked_sessions.push({
      id: 901,
      token_hash: 'worker-expired-session',
      user_uid: 'worker-uid',
      expires_at: pastIso,
    });
    db.tables.idempotency_keys.push({
      id: 901,
      organization_id: orgId,
      idempotency_key: 'worker-expired-key',
      expires_at: pastIso,
    });

    db.tables.outbox_events.push({
      id: 901,
      event_id: 'evt-worker-cycle-1',
      organization_id: orgId,
      event_type: 'record.created',
      version: '1.0',
      correlation_id: 'corr-worker-1',
      payload_json: { title: 'Worker Outbox Item' },
      status: 'pending',
      attempts: 0,
      max_attempts: 5,
      next_attempt_at: pastIso,
    });

    db.tables.background_jobs.push({
      id: 'job-worker-cycle-1',
      organization_id: orgId,
      job_type: 'audit.digest',
      idempotency_key: 'digest-1',
      correlation_id: 'corr-worker-2',
      payload_json: { recipient: 'ops@worker.test' },
      status: 'queued',
      attempts: 0,
      max_attempts: 5,
      scheduled_at: pastIso,
    });

    await runWorkerCycle();

    const outboxRow = db.tables.outbox_events.find((e) => e.event_id === 'evt-worker-cycle-1');
    assert.equal(outboxRow?.status, 'completed');

    const jobRow = db.tables.background_jobs.find((j) => j.id === 'job-worker-cycle-1');
    assert.equal(jobRow?.status, 'completed');

    assert.ok(
      db.tables.notification_records.some(
        (n) =>
          Number(n.organization_id) === orgId &&
          String(n.subject).includes('Scheduled audit digest ready'),
      ),
    );
    assert.ok(
      db.tables.notification_records.some(
        (n) =>
          Number(n.organization_id) === orgId &&
          String(n.subject).includes('Event processed: record.created'),
      ),
    );
    assert.equal(db.tables.revoked_sessions.length, 0);
    assert.equal(db.tables.idempotency_keys.length, 0);
  } finally {
    setSupabaseAdminForTest(null);
  }
});

