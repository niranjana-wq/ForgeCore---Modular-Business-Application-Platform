import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { createStructuredLogger, loadRuntimeConfig } from './core/config.ts';
import { buildOpenApiSpec } from './core/openapi.ts';
import { attachCorrelationId, type AuthRequest } from './middleware/auth.ts';
import { apiRouter } from './core/router.ts';
import { getEmailProviderStatus } from './core/email.ts';
import {
  collectOperationalMetrics,
  computeDurationSummary,
  getRecentSpans,
  getTelemetryCounters,
  recordDurationMetric,
} from './core/telemetry.ts';
import {
  getPublicSupabaseConfig,
  getServiceKeyRoleWarning,
  getSupabaseAdmin,
  getSupabaseUrlValidationError,
} from './lib/supabase-admin.ts';

export function createApiApp() {
  const config = loadRuntimeConfig();
  const logger = createStructuredLogger('forgecore-api', config.LOG_LEVEL);

  const app = express();
  app.set('trust proxy', 1);

  const supabaseOrigin = (() => {
    const raw = (config.SUPABASE_PROJECT_URL || config.SUPABASE_URL || config.VITE_SUPABASE_URL || '').trim();
    if (!raw) return null;
    try {
      return new URL(raw).origin;
    } catch {
      return null;
    }
  })();

  app.use(
    helmet({
      contentSecurityPolicy: config.isProductionLike
        ? {
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: ["'self'"],
              styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
              fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
              imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
              connectSrc: [
                "'self'",
                ...(supabaseOrigin ? [supabaseOrigin] : []),
                'https://*.supabase.co',
                'wss://*.supabase.co',
              ],
              frameAncestors: ["'self'", 'https://aistudio.google.com', 'https://*.googleusercontent.com'],
            },
          }
        : false,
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

      const explicitOrigins = config.corsOrigins.filter((o) => o !== '*');
      const allowAllInDev =
        !config.isProductionLike &&
        (config.corsOrigins.length === 0 || config.corsOrigins.includes('*'));

      if (
        !origin ||
        sameOrigin ||
        runtimeOrigins.includes(origin) ||
        explicitOrigins.includes(origin) ||
        allowAllInDev
      ) {
        callback(null, { origin: true, credentials: true });
        return;
      }
      callback(new Error('Origin not allowed by CORS policy'));
    }),
  );

  app.use(express.json({ limit: '2mb' }));
  app.use(attachCorrelationId);

  let httpRequestsTotal = 0;
  let httpErrorsTotal = 0;
  let rateLimitedTotal = 0;

  app.use((req: AuthRequest, res, next) => {
    if (!req.originalUrl.startsWith('/api')) {
      next();
      return;
    }
    const started = performance.now();
    res.on('finish', () => {
      const durationMs = Number((performance.now() - started).toFixed(2));
      recordDurationMetric('api_request', durationMs);
      httpRequestsTotal += 1;
      if (res.statusCode >= 500) httpErrorsTotal += 1;
      if (res.statusCode === 429) rateLimitedTotal += 1;
      logger.info('http_request', {
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        durationMs,
        correlationId: req.correlationId ?? 'unknown',
        traceId: req.traceId ?? null,
        spanId: req.spanId ?? null,
        organizationId: req.tenant?.organizationId ?? null,
      });
    });
    next();
  });

  app.get('/api/v1/metrics', async (req: AuthRequest, res) => {
    const runtimeConfig = loadRuntimeConfig();
    const emailStatus = getEmailProviderStatus();
    const uptimeSeconds = Math.floor(process.uptime());
    const memoryRssBytes = process.memoryUsage().rss;
    const operational = await collectOperationalMetrics();
    const apiLatency = computeDurationSummary('api_request');
    const outboxLatency = computeDurationSummary('worker_outbox');
    const jobLatency = computeDurationSummary('worker_job');
    const claimLatency = computeDurationSummary('db_claim');
    const telemetryCounters = getTelemetryCounters();
    const format = String(req.query.format ?? '').toLowerCase();
    const acceptsPrometheus =
      format === 'prometheus' || String(req.headers.accept ?? '').includes('text/plain');

    if (acceptsPrometheus) {
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      res.send(
        [
          '# HELP forgecore_http_requests_total Total API requests handled',
          '# TYPE forgecore_http_requests_total counter',
          `forgecore_http_requests_total ${httpRequestsTotal}`,
          '# HELP forgecore_http_errors_total Total API 5xx responses',
          '# TYPE forgecore_http_errors_total counter',
          `forgecore_http_errors_total ${httpErrorsTotal}`,
          '# HELP forgecore_rate_limited_total Total API 429 rate-limited responses',
          '# TYPE forgecore_rate_limited_total counter',
          `forgecore_rate_limited_total ${rateLimitedTotal}`,
          '# HELP forgecore_process_uptime_seconds Process uptime in seconds',
          '# TYPE forgecore_process_uptime_seconds gauge',
          `forgecore_process_uptime_seconds ${uptimeSeconds}`,
          '# HELP forgecore_memory_rss_bytes Resident set memory bytes',
          '# TYPE forgecore_memory_rss_bytes gauge',
          `forgecore_memory_rss_bytes ${memoryRssBytes}`,
          '# HELP forgecore_outbox_queue_depth Current outbox events grouped by active status',
          '# TYPE forgecore_outbox_queue_depth gauge',
          `forgecore_outbox_queue_depth{status="pending"} ${operational.queueDepth.outboxPending}`,
          `forgecore_outbox_queue_depth{status="failed"} ${operational.queueDepth.outboxFailed}`,
          `forgecore_outbox_queue_depth{status="processing"} ${operational.queueDepth.outboxProcessing}`,
          '# HELP forgecore_outbox_dead_letter_total Current dead-letter outbox events',
          '# TYPE forgecore_outbox_dead_letter_total gauge',
          `forgecore_outbox_dead_letter_total ${operational.queueDepth.outboxDeadLetter}`,
          '# HELP forgecore_jobs_queue_depth Current background jobs grouped by active status',
          '# TYPE forgecore_jobs_queue_depth gauge',
          `forgecore_jobs_queue_depth{status="queued"} ${operational.queueDepth.jobsQueued}`,
          `forgecore_jobs_queue_depth{status="failed"} ${operational.queueDepth.jobsFailed}`,
          `forgecore_jobs_queue_depth{status="running"} ${operational.queueDepth.jobsRunning}`,
          '# HELP forgecore_jobs_dead_letter_total Current dead-letter background jobs',
          '# TYPE forgecore_jobs_dead_letter_total gauge',
          `forgecore_jobs_dead_letter_total ${operational.queueDepth.jobsDeadLetter}`,
          '# HELP forgecore_oldest_pending_outbox_age_seconds Age in seconds of oldest pending or failed outbox event',
          '# TYPE forgecore_oldest_pending_outbox_age_seconds gauge',
          `forgecore_oldest_pending_outbox_age_seconds ${operational.oldestPendingAgeSeconds.outbox}`,
          '# HELP forgecore_oldest_pending_job_age_seconds Age in seconds of oldest due queued or failed background job',
          '# TYPE forgecore_oldest_pending_job_age_seconds gauge',
          `forgecore_oldest_pending_job_age_seconds ${operational.oldestPendingAgeSeconds.jobs}`,
          '# HELP forgecore_workers_online Active healthy worker nodes',
          '# TYPE forgecore_workers_online gauge',
          `forgecore_workers_online ${operational.workers.onlineCount}`,
          '# HELP forgecore_workers_stale Stale worker nodes exceeding heartbeat threshold',
          '# TYPE forgecore_workers_stale gauge',
          `forgecore_workers_stale ${operational.workers.staleCount}`,
          '# HELP forgecore_http_request_duration_ms_avg Average HTTP request latency in ms',
          '# TYPE forgecore_http_request_duration_ms_avg gauge',
          `forgecore_http_request_duration_ms_avg ${apiLatency.avgMs}`,
          '# HELP forgecore_http_request_duration_ms_p95 95th percentile HTTP request latency in ms',
          '# TYPE forgecore_http_request_duration_ms_p95 gauge',
          `forgecore_http_request_duration_ms_p95 ${apiLatency.p95Ms}`,
          '# HELP forgecore_worker_job_duration_ms_avg Average worker background job execution latency in ms',
          '# TYPE forgecore_worker_job_duration_ms_avg gauge',
          `forgecore_worker_job_duration_ms_avg ${jobLatency.avgMs}`,
          '# HELP forgecore_worker_job_duration_ms_p95 95th percentile worker background job execution latency in ms',
          '# TYPE forgecore_worker_job_duration_ms_p95 gauge',
          `forgecore_worker_job_duration_ms_p95 ${jobLatency.p95Ms}`,
          '# HELP forgecore_worker_outbox_duration_ms_avg Average outbox dispatch latency in ms',
          '# TYPE forgecore_worker_outbox_duration_ms_avg gauge',
          `forgecore_worker_outbox_duration_ms_avg ${outboxLatency.avgMs}`,
        ].join('\n') + '\n',
      );
      return;
    }

    res.json({
      service: 'forgecore-platform',
      environment: runtimeConfig.NODE_ENV,
      uptimeSeconds,
      memoryRssBytes,
      httpRequestsTotal,
      httpErrorsTotal,
      rateLimitedTotal,
      emailConfigured: emailStatus.configured,
      emailProvider: emailStatus.provider,
      backgroundWorkerSweepEnabled: runtimeConfig.inProcessOutboxSweepEnabled,
      queueDepth: operational.queueDepth,
      oldestPendingAgeSeconds: operational.oldestPendingAgeSeconds,
      workers: operational.workers,
      latency: {
        apiRequest: apiLatency,
        workerOutbox: outboxLatency,
        workerJob: jobLatency,
        dbClaim: claimLatency,
      },
      workerCounters: telemetryCounters,
      tracing: {
        traceparentProtocol: 'w3c-trace-context',
        otelConfigured: Boolean(runtimeConfig.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT.trim()),
        otelServiceName: runtimeConfig.OTEL_SERVICE_NAME,
        recentSpansCount: getRecentSpans().length,
      },
      trace_id: req.traceId,
      correlation_id: req.correlationId,
      timestamp: new Date().toISOString(),
    });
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
    const urlError = getSupabaseUrlValidationError();
    const keyWarning = getServiceKeyRoleWarning();
    if (!cfg.configured || urlError || keyWarning) {
      res.status(503).json({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: urlError ?? keyWarning ?? 'Backend identity/database configuration incomplete.',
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
