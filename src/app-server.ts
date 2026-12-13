import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { createStructuredLogger, loadRuntimeConfig } from './core/config.ts';
import { buildOpenApiSpec } from './core/openapi.ts';
import { attachCorrelationId, type AuthRequest } from './middleware/auth.ts';
import { apiRouter } from './core/router.ts';
import {
  getPublicSupabaseConfig,
  getServiceKeyRoleWarning,
  getSupabaseAdmin,
} from './lib/supabase-admin.ts';

export function createApiApp() {
  const config = loadRuntimeConfig();
  const logger = createStructuredLogger('forgecore-api', config.LOG_LEVEL);

  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: config.isProductionLike ? undefined : false,
      crossOriginEmbedderPolicy: false,
    }),
  );

  const resolveRuntimeOrigins = (): string[] => {
    const origins = new Set<string>();
    for (const candidate of [process.env.APP_URL, process.env.SHARED_APP_URL]) {
      if (!candidate) continue;
      try {
        const parsed = new URL(candidate);
        origins.add(parsed.origin);
        if (parsed.hostname.startsWith('ais-dev-')) {
          origins.add(`${parsed.protocol}//${parsed.hostname.replace(/^ais-dev-/, 'ais-pre-')}${parsed.port ? `:${parsed.port}` : ''}`);
        }
      } catch {
        // Ignore malformed URL env values
      }
    }
    return Array.from(origins);
  };

  app.use(
    '/api',
    cors((req, callback) => {
      const rawOrigin = req.headers.origin;
      const origin = typeof rawOrigin === 'string' ? rawOrigin.trim().replace(/\/+$/, '') : '';
      const forwardedHosts = String(req.headers['x-forwarded-host'] ?? '')
        .split(',')
        .map((h) => h.trim())
        .filter(Boolean);
      const candidateHosts = [
        typeof req.headers.host === 'string' ? req.headers.host.trim() : '',
        ...forwardedHosts,
        req.hostname,
      ].filter(Boolean);

      const sameOrigin = Boolean(
        origin &&
          candidateHosts.some((h) => origin === `http://${h}` || origin === `https://${h}`),
      );
      const runtimeOrigins = resolveRuntimeOrigins();

      if (
        !origin ||
        sameOrigin ||
        config.corsOrigins.length === 0 ||
        config.corsOrigins.includes('*') ||
        config.corsOrigins.includes(origin) ||
        runtimeOrigins.includes(origin)
      ) {
        callback(null, { origin: true, credentials: true });
        return;
      }
      callback(new Error('Origin not allowed by CORS policy'));
    }),
  );

  app.use(express.json({ limit: '2mb' }));
  app.use(attachCorrelationId);

  app.use((req: AuthRequest, res, next) => {
    if (!req.originalUrl.startsWith('/api')) {
      next();
      return;
    }
    const started = Date.now();
    res.on('finish', () => {
      logger.info('http_request', {
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        durationMs: Date.now() - started,
        correlationId: req.correlationId ?? 'unknown',
        organizationId: req.tenant?.organizationId ?? null,
      });
    });
    next();
  });

  app.get('/api/v1/health/live', (req: AuthRequest, res) => {
    res.json({
      status: 'alive',
      service: 'forgecore-platform',
      correlation_id: req.correlationId,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/v1/health/startup', (req: AuthRequest, res) => {
    res.json({
      status: 'started',
      service: 'forgecore-platform',
      environment: config.NODE_ENV,
      correlation_id: req.correlationId,
    });
  });

  app.get('/api/v1/health/ready', async (req: AuthRequest, res) => {
    const cfg = getPublicSupabaseConfig();
    const keyWarning = getServiceKeyRoleWarning();
    if (!cfg.configured || keyWarning) {
      res.status(503).json({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: keyWarning ?? 'Backend identity/database configuration incomplete.',
          correlation_id: req.correlationId ?? 'api',
        },
      });
      return;
    }

    try {
      const { error } = await getSupabaseAdmin().from('users').select('id').limit(1);
      if (error) {
        res.status(503).json({
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: error.message,
            correlation_id: req.correlationId ?? 'api',
          },
        });
        return;
      }
      res.json({
        status: 'ready',
        service: 'forgecore-platform',
        correlation_id: req.correlationId,
      });
    } catch (err) {
      res.status(503).json({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: err instanceof Error ? err.message : 'Readiness probe failed.',
          correlation_id: req.correlationId ?? 'api',
        },
      });
    }
  });

  app.get('/api/v1/openapi.json', (_req, res) => {
    res.json(buildOpenApiSpec('/api/v1'));
  });

  // Versioned ForgeCore REST API (/api/v1)
  app.use('/api/v1', apiRouter);
  app.use('/api', (req, res) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: `API endpoint ${req.method} ${req.originalUrl} not found.`,
        correlation_id: req.headers['x-correlation-id'] ?? 'api',
      },
    });
  });
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!req.originalUrl.startsWith('/api')) {
      next(err);
      return;
    }
    const message = err instanceof Error ? err.message : 'Unexpected server error.';
    const status = /cors/i.test(message) ? 403 : 500;
    res.status(status).json({
      error: {
        code: status === 403 ? 'CORS_FORBIDDEN' : 'INTERNAL_ERROR',
        message,
        correlation_id: req.headers['x-correlation-id'] ?? 'api',
      },
    });
  });

  return app;
}
