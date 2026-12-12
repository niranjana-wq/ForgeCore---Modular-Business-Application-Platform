import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isPrivateIpAddress,
  parseOrganizationHeader,
  scrubMetadata,
  signWebhookPayload,
  validateWebhookEndpoint,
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

test('isPrivateIpAddress detects IPv4 and IPv6 local ranges accurately', () => {
  assert.equal(isPrivateIpAddress('127.0.0.1'), true);
  assert.equal(isPrivateIpAddress('::1'), true);
  assert.equal(isPrivateIpAddress('fe80::1'), true);
  assert.equal(isPrivateIpAddress('8.8.8.8'), false);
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
