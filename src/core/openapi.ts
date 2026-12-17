export function buildOpenApiSpec(basePath = '/api/v1') {
  return {
    openapi: '3.1.0',
    info: {
      title: 'ForgeCore Platform API',
      version: '1.0.0',
      description:
        'Multi-tenant SaaS core API for authentication, organizations, RBAC, variation modules, records, outbox events, background jobs, notifications, integrations, and scoped tenant API keys.',
    },
    servers: [{ url: basePath }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Supabase JWT session token or scoped tenant API key (fc_live_...)',
        },
      },
      parameters: {
        OrganizationHeader: {
          name: 'X-Organization-Id',
          in: 'header',
          required: true,
          schema: { type: 'integer', minimum: 1 },
          description: 'Active organization tenant ID',
        },
        IdempotencyKeyHeader: {
          name: 'Idempotency-Key',
          in: 'header',
          required: false,
          schema: { type: 'string', minLength: 10, maxLength: 128 },
          description: 'Optional client idempotency key for safe retries on mutations',
        },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/health': { get: { summary: 'Database and configuration health summary', security: [] } },
      '/health/live': { get: { summary: 'Liveness probe', security: [] } },
      '/health/ready': { get: { summary: 'Readiness probe checking Supabase/DB connectivity', security: [] } },
      '/health/startup': { get: { summary: 'Startup probe', security: [] } },
      '/metrics': { get: { summary: 'Operational telemetry counters (JSON or Prometheus text)', security: [] } },
      '/openapi.json': { get: { summary: 'OpenAPI 3.1 specification', security: [] } },
      '/auth/config': { get: { summary: 'Public Supabase client config', security: [] } },
      '/auth/register': { post: { summary: 'Register user account', security: [] } },
      '/auth/logout': { post: { summary: 'Revoke current bearer session token' } },
      '/me': {
        get: { summary: 'Get authenticated user profile and memberships' },
        patch: { summary: 'Update display name' },
      },
      '/organizations': {
        post: {
          summary: 'Create organization with default roles and modules (returns 409 on duplicate name/slug)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: {
                    name: { type: 'string', minLength: 1, maxLength: 120 },
                    appProfile: { type: 'string', enum: ['core', 'leadflow', 'hrflow', 'artcraft'] },
                    slug: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Organization provisioned' },
            '400': { description: 'Validation error' },
            '409': { description: 'Duplicate organization name or slug' },
          },
        },
      },
      '/tenants/context': { get: { summary: 'Get active organization context, roles, and permissions' } },
      '/tenants/organization': { patch: { summary: 'Update organization settings and usage quotas' } },
      '/tenants/memberships': {
        get: { summary: 'List organization members and roles' },
        post: { summary: 'Invite or add a member (quota-enforced, returns emailDelivery summary)' },
      },
      '/tenants/memberships/{membershipId}': {
        patch: { summary: 'Update membership status (active, invited, suspended, revoked)' },
        delete: { summary: 'Remove organization membership' },
      },
      '/tenants/memberships/{membershipId}/roles': {
        put: {
          summary: 'Assign roles to organization membership (escalation-guarded & last-owner protected)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['roleIds'],
                  properties: {
                    roleIds: {
                      type: 'array',
                      minItems: 1,
                      items: { type: 'integer', minimum: 1 },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Roles updated' },
            '400': { description: 'Invalid roleIds payload or LAST_OWNER_PROTECTED' },
            '403': { description: 'Privilege escalation denied or missing members.manage permission' },
            '404': { description: 'Membership not found in active organization' },
          },
        },
      },
      '/tenants/roles': {
        get: { summary: 'List organization roles and permissions' },
        post: { summary: 'Create custom role' },
      },
      '/tenants/roles/{roleId}': {
        put: { summary: 'Update role permissions' },
        delete: { summary: 'Delete custom role' },
      },
      '/tenants/permissions': {
        post: { summary: 'Register organization-scoped custom permission' },
      },
      '/tenants/modules': {
        get: { summary: 'List enabled/installed variation modules' },
        post: { summary: 'Create UI-defined custom variation module' },
      },
      '/tenants/modules/{moduleKey}': {
        put: { summary: 'Toggle module enabled state' },
        delete: { summary: 'Uninstall or delete custom variation module' },
      },
      '/tenants/modules/{moduleKey}/schema': {
        put: { summary: 'Save custom fields, workflow stages, and pipeline board config' },
      },
      '/tenants/records': {
        get: { summary: 'List/search tenant variation records using keyset cursor pagination (?cursor, ?limit)' },
        post: { summary: 'Create variation record (supports Idempotency-Key & assignment notifications)' },
      },
      '/tenants/records/{recordId}': {
        patch: { summary: 'Update variation record (supports expectedVersion optimistic concurrency)' },
        delete: { summary: 'Delete variation record' },
      },
      '/tenants/devices': {
        get: { summary: 'List paired and pending devices for active organization' },
      },
      '/tenants/devices/pair-code': {
        post: { summary: 'Generate short-lived pairing code for mobile, desktop, or web companion' },
      },
      '/tenants/devices/claim': {
        post: { summary: 'Claim pairing code and bind physical deviceId to organization' },
      },
      '/tenants/devices/{deviceId}/heartbeat': {
        post: { summary: 'Update paired device last_seen_at and declared capabilities' },
      },
      '/tenants/devices/{deviceId}': {
        delete: { summary: 'Revoke a paired device from offline sync and routing' },
      },
      '/tenants/sync/pull': {
        get: { summary: 'Pull delta tenant records and module schemas since ISO timestamp or cursor' },
      },
      '/tenants/sync/push': {
        post: { summary: 'Push queued offline mutations with idempotency and conflict detection' },
      },
      '/tenants/sync/conflicts': {
        get: { summary: 'List optimistic concurrency sync conflicts' },
      },
      '/tenants/sync/conflicts/{conflictId}/resolve': {
        post: { summary: 'Resolve sync conflict via local, server, or merge strategy' },
      },
      '/tenants/ai/extract': {
        post: { summary: 'Extract structured domain record from image OCR, PDF, voice audio, or text note into review queue' },
      },
      '/tenants/ai/reviews': {
        get: { summary: 'List AI extraction human review queue items for active organization' },
      },
      '/tenants/ai/reviews/{reviewId}/approve': {
        post: { summary: 'Approve AI review item and transactionally create a validated tenant record' },
      },
      '/tenants/ai/reviews/{reviewId}/reject': {
        post: { summary: 'Reject AI review item and record audit entry' },
      },
      '/tenants/outbox': { get: { summary: 'List transactional outbox events' } },
      '/tenants/outbox/dispatch': { post: { summary: 'Dispatch pending outbox events' } },
      '/tenants/outbox/{id}/retry': { post: { summary: 'Retry failed or dead-letter outbox event' } },
      '/tenants/jobs': {
        get: { summary: 'List durable background jobs with optional ?executionTarget and ?status routing filters' },
        post: { summary: 'Enqueue idempotent background job with optional local/cloud executionTarget, targetDeviceId, and requiredCapabilities' },
      },
      '/tenants/jobs/{jobId}/cancel': { post: { summary: 'Cancel queued background job' } },
      '/tenants/jobs/{jobId}/retry': { post: { summary: 'Re-queue failed or dead-letter background job' } },
      '/tenants/workers': {
        get: { summary: 'Inspect active/stale cloud and local worker_nodes (?workerMode), queue depth, and oldest pending ages' },
      },
      '/tenants/notifications': {
        get: { summary: 'List notification delivery records using keyset cursor pagination (?cursor, ?limit)' },
        post: { summary: 'Send in-app or email notification with delivery outcome' },
      },
      '/tenants/notifications/{notificationId}/retry': {
        post: { summary: 'Retry a queued or failed notification delivery' },
      },
      '/tenants/notifications/preferences': {
        get: { summary: 'List recipient channel unsubscribe preferences' },
        put: { summary: 'Update recipient channel opt-in/unsubscribe preference' },
      },
      '/tenants/integrations': {
        get: { summary: 'List configured outbound integration adapters' },
        post: { summary: 'Register SSRF-validated integration adapter with encrypted credential' },
      },
      '/tenants/integrations/{integrationId}': {
        delete: { summary: 'Remove integration adapter' },
      },
      '/tenants/integrations/{integrationId}/rotate-secret': {
        post: { summary: 'Rotate encrypted webhook signing secret for an integration' },
      },
      '/tenants/integrations/{integrationId}/test': {
        post: { summary: 'Ping integration adapter with HMAC-SHA256 signed payload' },
      },
      '/tenants/api-keys': {
        get: { summary: 'List scoped tenant API keys' },
        post: { summary: 'Issue scoped tenant API key (quota-enforced)' },
      },
      '/tenants/api-keys/{keyId}': {
        delete: { summary: 'Revoke scoped tenant API key' },
      },
      '/tenants/audit': { get: { summary: 'Query immutable tenant audit log using keyset cursor pagination (?cursor, ?limit)' } },
      '/tenants/export': { get: { summary: 'Export tenant snapshot (JSON or CSV)' } },
      '/tenants/import': { post: { summary: 'Restore tenant snapshot (quota-enforced)' } },
      '/tenants/security-check': { post: { summary: 'Run live tenant isolation & RBAC verification' } },
    },
  };
}
