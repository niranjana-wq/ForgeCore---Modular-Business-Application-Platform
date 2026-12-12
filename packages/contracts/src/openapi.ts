import { FORGECORE_API_VERSION } from './index.ts';

export function buildOpenApiSpec(serverUrl = '/api/v1') {
  const errorResponse = (description: string) => ({
    description,
    content: {
      'application/json': {
        schema: { $ref: '#/components/schemas/ApiError' },
      },
    },
  });

  return {
    openapi: '3.1.0',
    info: {
      title: 'ForgeCore Modular Business Platform API',
      version: FORGECORE_API_VERSION,
      description:
        'Versioned multi-tenant REST API for ForgeCore platform infrastructure and independent domain modules (LeadFlow, HRFlow).',
    },
    servers: [{ url: serverUrl, description: 'ForgeCore API v1' }],
    security: [{ BearerAuth: [], OrganizationHeader: [] }],
    components: {
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT or fc_live_ API Key',
        },
        OrganizationHeader: {
          type: 'apiKey',
          in: 'header',
          name: 'X-Organization-Id',
        },
      },
      schemas: {
        ApiError: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message', 'correlation_id'],
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                correlation_id: { type: 'string' },
              },
            },
          },
        },
        ModuleManifest: {
          type: 'object',
          required: ['id', 'version', 'name', 'coreCompatibility', 'permissions', 'license'],
          properties: {
            id: { type: 'string' },
            version: { type: 'string' },
            name: { type: 'string' },
            dependencies: { type: 'array', items: { type: 'string' } },
            coreCompatibility: { type: 'string' },
            permissions: { type: 'array', items: { type: 'string' } },
            migrations: { type: 'array', items: { type: 'string' } },
            routes: { type: 'array', items: { type: 'string' } },
            uiEntries: { type: 'array', items: { type: 'string' } },
            platformSupport: { type: 'array', items: { type: 'string' } },
            license: { type: 'string' },
          },
        },
        TenantRecord: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            organizationId: { type: 'integer' },
            moduleKey: { type: 'string' },
            title: { type: 'string' },
            status: { type: 'string' },
            dataJson: { type: 'object' },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
    paths: {
      '/health': {
        get: {
          summary: 'Platform health check',
          security: [],
          responses: { '200': { description: 'Health status' } },
        },
      },
      '/health/live': {
        get: {
          summary: 'Liveness probe',
          security: [],
          responses: { '200': { description: 'Process is alive' } },
        },
      },
      '/health/ready': {
        get: {
          summary: 'Readiness probe',
          security: [],
          responses: {
            '200': { description: 'Dependencies ready' },
            '503': errorResponse('Dependencies unavailable'),
          },
        },
      },
      '/me': {
        get: {
          summary: 'Current authenticated user and organization memberships',
          security: [{ BearerAuth: [] }],
          responses: {
            '200': { description: 'Authenticated user profile' },
            '401': errorResponse('Unauthorized'),
          },
        },
      },
      '/tenants/records': {
        get: {
          summary: 'List tenant-scoped records with pagination, filtering, and sorting',
          responses: {
            '200': { description: 'Paginated tenant records' },
            '400': errorResponse('Missing or invalid organization context'),
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden'),
            '429': errorResponse('Rate limited'),
          },
        },
        post: {
          summary: 'Create tenant-scoped record (supports Idempotency-Key header)',
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: false,
              schema: { type: 'string' },
            },
          ],
          responses: {
            '201': { description: 'Record created' },
            '400': errorResponse('Validation error'),
            '401': errorResponse('Unauthorized'),
            '403': errorResponse('Forbidden'),
          },
        },
      },
      '/tenants/modules': {
        get: {
          summary: 'List installed/enabled modules for active organization',
          responses: { '200': { description: 'Module list' } },
        },
      },
      '/tenants/modules/lifecycle': {
        post: {
          summary: 'Install, enable, disable, upgrade, or uninstall a module',
          responses: {
            '200': { description: 'Module lifecycle updated' },
            '400': errorResponse('Dependency or confirmation error'),
            '403': errorResponse('Forbidden'),
          },
        },
      },
      '/tenants/audit': {
        get: {
          summary: 'Query append-only audit logs with filtering and pagination',
          responses: { '200': { description: 'Audit logs' } },
        },
      },
      '/tenants/jobs': {
        get: {
          summary: 'List tenant-scoped background jobs',
          responses: { '200': { description: 'Background jobs' } },
        },
        post: {
          summary: 'Enqueue a tenant-scoped background job',
          responses: { '202': { description: 'Job queued' } },
        },
      },
    },
  };
}
