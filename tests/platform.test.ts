import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decryptCredential,
  encryptCredential,
  isPrivateIpAddress,
  parseOrganizationHeader,
  resolveWebhookSigningSecret,
  scrubMetadata,
  signWebhookPayload,
  validateWebhookEndpoint,
  verifyWebhookSignature,
} from '../src/core/security.ts';
import {
  DEFAULT_TENANT_QUOTAS,
  mergeVariationCatalog,
  resolveTenantQuotas,
  VARIATION_CATALOG,
} from '../src/apps/variations/registry.ts';

test('validateWebhookEndpoint rejects loopback, private IPv4, and non-HTTP protocols', () => {
  assert.ok(validateWebhookEndpoint('http://localhost:3000/hook'));
  assert.ok(validateWebhookEndpoint('http://127.0.0.1/hook'));
  assert.ok(validateWebhookEndpoint('http://169.254.169.254/latest/meta-data'));
  assert.ok(validateWebhookEndpoint('http://10.0.0.5/hook'));
  assert.ok(validateWebhookEndpoint('http://192.168.1.25/hook'));
  assert.ok(validateWebhookEndpoint('http://172.16.0.10/hook'));
  assert.ok(validateWebhookEndpoint('ftp://hooks.example.com/file'));
  assert.equal(validateWebhookEndpoint('https://hooks.example.com/forgecore'), null);
});

test('isPrivateIpAddress detects IPv4, IPv6, and IPv4-mapped IPv6 local ranges accurately', () => {
  assert.equal(isPrivateIpAddress('127.0.0.1'), true);
  assert.equal(isPrivateIpAddress('::1'), true);
  assert.equal(isPrivateIpAddress('fe80::1'), true);
  assert.equal(isPrivateIpAddress('fe95::1'), true);
  assert.equal(isPrivateIpAddress('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateIpAddress('::ffff:7f00:1'), true);
  assert.equal(isPrivateIpAddress('::ffff:a9fe:a9fe'), true);
  assert.equal(isPrivateIpAddress('::ffff:ac10:1'), true);
  assert.equal(isPrivateIpAddress('8.8.8.8'), false);
  assert.equal(isPrivateIpAddress('::ffff:0808:0808'), false);
  assert.ok(validateWebhookEndpoint('http://[::ffff:169.254.169.254]/latest/meta-data'));
  assert.ok(validateWebhookEndpoint('http://[::ffff:127.0.0.1]/hook'));
});

test('scrubMetadata redacts nested credential and token keys', () => {
  const scrubbed = scrubMetadata({
    organizationId: 42,
    apiKey: 'secret-value',
    nested: {
      supabase_service_role_key: 'top-secret',
      action: 'created',
    },
  });

  assert.equal(scrubbed.organizationId, 42);
  assert.equal(scrubbed.apiKey, '[REDACTED]');
  assert.deepEqual(scrubbed.nested, {
    supabase_service_role_key: '[REDACTED]',
    action: 'created',
  });
});

test('signWebhookPayload produces deterministic HMAC-SHA256 signatures', () => {
  const sig1 = signWebhookPayload('{"hello":"world"}', 'test-secret');
  const sig2 = signWebhookPayload('{"hello":"world"}', 'test-secret');
  const sig3 = signWebhookPayload('{"hello":"other"}', 'test-secret');

  assert.match(sig1, /^sha256=[a-f0-9]{64}$/);
  assert.equal(sig1, sig2);
  assert.notEqual(sig1, sig3);
});

test('parseOrganizationHeader enforces positive integer tenant IDs', () => {
  assert.equal(parseOrganizationHeader('12'), 12);
  assert.equal(parseOrganizationHeader(['7', '8']), 7);
  assert.equal(parseOrganizationHeader('0'), null);
  assert.equal(parseOrganizationHeader('-3'), null);
  assert.equal(parseOrganizationHeader('abc'), null);
  assert.equal(parseOrganizationHeader(undefined), null);
});

test('VARIATION_CATALOG defines declarative schemas and LeadFlow pipeline support', () => {
  assert.ok(VARIATION_CATALOG.length >= 3);
  for (const variation of VARIATION_CATALOG) {
    assert.ok(variation.moduleKey);
    assert.ok(variation.statuses.length >= 2);
    assert.ok(variation.fields.length >= 2);
  }
  const leadflow = VARIATION_CATALOG.find((v) => v.moduleKey === 'variation.leadflow');
  assert.equal(leadflow?.supportsPipelineBoard, true);
});

test('resolveTenantQuotas applies defaults, accepts valid integer overrides, and clamps out-of-range values', () => {
  assert.deepEqual(resolveTenantQuotas(undefined), DEFAULT_TENANT_QUOTAS);
  assert.deepEqual(resolveTenantQuotas(null), DEFAULT_TENANT_QUOTAS);

  assert.deepEqual(
    resolveTenantQuotas({
      quotas: { maxMembers: 100, maxRecords: 2500, maxApiKeys: 25 },
    }),
    { maxMembers: 100, maxRecords: 2500, maxApiKeys: 25 },
  );

  assert.deepEqual(
    resolveTenantQuotas({
      quotas: { maxMembers: 0, maxRecords: 999999, maxApiKeys: -5 },
    }),
    DEFAULT_TENANT_QUOTAS,
  );
});

test('mergeVariationCatalog merges built-in stage overrides and UI-created custom variation modules', () => {
  const merged = mergeVariationCatalog([
    {
      moduleKey: 'variation.leadflow',
      configJson: {
        customDescriptor: {
          statuses: ['intake', 'quoted', 'closed'],
          supportsPipelineBoard: true,
          boardLabel: 'Custom Sales Board',
        },
      },
    },
    {
      moduleKey: 'variation.asset_tracker',
      configJson: {
        customDescriptor: {
          appName: 'Asset Tracker',
          recordNoun: 'Asset',
          domainSummary: 'Equipment inventory and maintenance tracking.',
          statuses: ['in_stock', 'assigned', 'retired'],
          supportsPipelineBoard: true,
          boardLabel: 'Asset Board',
        },
        customFields: [
          { key: 'serialNumber', label: 'Serial Number', type: 'text' },
          { key: 'cost', label: 'Cost', type: 'number' },
        ],
      },
    },
  ]);

  const leadflow = merged.find((v) => v.moduleKey === 'variation.leadflow');
  assert.deepEqual(leadflow?.statuses, ['intake', 'quoted', 'closed']);
  assert.equal(leadflow?.boardLabel, 'Custom Sales Board');

  const custom = merged.find((v) => v.moduleKey === 'variation.asset_tracker');
  assert.ok(custom);
  assert.equal(custom.isCustomModule, true);
  assert.equal(custom.appName, 'Asset Tracker');
  assert.equal(custom.recordNoun, 'Asset');
  assert.deepEqual(custom.statuses, ['in_stock', 'assigned', 'retired']);
  assert.equal(custom.fields.length, 2);
});

test('encryptCredential / decryptCredential performs authenticated AES-256-GCM round-trip and detects tampering', () => {
  const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const payload = JSON.stringify({ webhookSecret: 'whsec_test_secret_123' });
  const encrypted = encryptCredential(payload, key);
  assert.ok(encrypted.startsWith('v1:'));
  assert.equal(decryptCredential(encrypted, key), payload);

  const tampered = `${encrypted.slice(0, -2)}aa`;
  assert.throws(() => decryptCredential(tampered, key));
});

test('resolveWebhookSigningSecret prefers FORGECORE_WEBHOOK_SECRET, fails closed in production without secret, and verifies HMAC timing-safely', () => {
  const prevNew = process.env.FORGECORE_WEBHOOK_SECRET;
  const prevOld = process.env.WEBHOOK_SIGNING_SECRET;
  const prevEnc = process.env.FORGECORE_ENCRYPTION_KEY;
  const prevEnv = process.env.NODE_ENV;
  try {
    process.env.WEBHOOK_SIGNING_SECRET = 'legacy-secret';
    process.env.FORGECORE_WEBHOOK_SECRET = 'preferred-forgecore-secret';
    assert.equal(resolveWebhookSigningSecret(), 'preferred-forgecore-secret');

    const body = '{"event":"record.created"}';
    const sig = signWebhookPayload(body);
    assert.equal(verifyWebhookSignature(body, sig), true);
    assert.equal(verifyWebhookSignature(body, `${sig.slice(0, -1)}0`), false);

    delete process.env.FORGECORE_WEBHOOK_SECRET;
    delete process.env.WEBHOOK_SIGNING_SECRET;
    delete process.env.FORGECORE_ENCRYPTION_KEY;
    process.env.NODE_ENV = 'production';
    assert.throws(() => resolveWebhookSigningSecret(), /FORGECORE_WEBHOOK_SECRET/);
  } finally {
    if (prevNew === undefined) delete process.env.FORGECORE_WEBHOOK_SECRET;
    else process.env.FORGECORE_WEBHOOK_SECRET = prevNew;
    if (prevOld === undefined) delete process.env.WEBHOOK_SIGNING_SECRET;
    else process.env.WEBHOOK_SIGNING_SECRET = prevOld;
    if (prevEnc === undefined) delete process.env.FORGECORE_ENCRYPTION_KEY;
    else process.env.FORGECORE_ENCRYPTION_KEY = prevEnc;
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
});
