import os from 'node:os';
import { z } from 'zod';

export type RuntimeEnv = 'development' | 'test' | 'staging' | 'production';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  CORS_ALLOWED_ORIGINS: z.string().default(''),
  SUPABASE_URL: z.string().default(''),
  SUPABASE_PROJECT_URL: z.string().default(''),
  SUPABASE_DEV_ANON_KEY: z.string().default(''),
  SUPABASE_DEV_SERVICE_ROLE_KEY: z.string().default(''),
  DEV_SVC_KEY: z.string().default(''),
  SUPABASE_ANON_KEY: z.string().default(''),
  SUPABASE_SERVICE_ROLE_KEY: z.string().default(''),
  VITE_SUPABASE_URL: z.string().default(''),
  VITE_SUPABASE_ANON_KEY: z.string().default(''),
  FORGECORE_WEBHOOK_SECRET: z.string().default(''),
  WEBHOOK_SIGNING_SECRET: z.string().default(''),
  FORGECORE_ENCRYPTION_KEY: z.string().default(''),
  RESEND_API_KEY: z.string().default(''),
  EMAIL_FROM: z.string().default('ForgeCore <onboarding@resend.dev>'),
  GMAIL_USER: z.string().default(''),
  GMAIL_APP_PASSWORD: z.string().default(''),
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.string().default(''),
  SMTP_SECURE: z.string().default(''),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  WORKER_ID: z.string().default(''),
  WORKER_MODE: z.enum(['cloud', 'local']).default('cloud'),
  WORKER_DEVICE_ID: z.string().default(''),
  WORKER_CAPABILITIES: z.string().default('outbox,jobs'),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60000).default(5000),
  WORKER_LEASE_SECONDS: z.coerce.number().int().min(5).max(3600).default(30),
  WORKER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  WORKER_STALE_AFTER_SECONDS: z.coerce.number().int().min(10).max(3600).default(90),
  ENABLE_IN_PROCESS_OUTBOX_SWEEP: z.string().default('true'),
  RATE_LIMIT_STORE: z.enum(['auto', 'memory', 'database']).default('auto'),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.string().default(''),
  OTEL_SERVICE_NAME: z.string().default('forgecore-platform'),
  GEMINI_API_KEY: z.string().default(''),
});

export type ForgeCoreConfig = z.infer<typeof EnvSchema> & {
  corsOrigins: string[];
  isProductionLike: boolean;
  webhookSecret: string;
  inProcessOutboxSweepEnabled: boolean;
  workerCapabilities: string[];
};

export function loadRuntimeConfig(
  env: Record<string, string | undefined> = process.env,
): ForgeCoreConfig {
  const normalized: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    normalized[key] = typeof value === 'string' && value.trim() === '' ? undefined : value;
  }

  let parsed = EnvSchema.safeParse(normalized);
  if (!parsed.success) {
    const invalidKeys = Array.from(
      new Set(
        parsed.error.issues
          .map((issue) => String(issue.path[0] ?? ''))
          .filter(Boolean),
      ),
    );
    const sanitized: Record<string, string | undefined> = { ...normalized };
    for (const key of invalidKeys) {
      delete sanitized[key];
    }
    if (invalidKeys.length > 0) {
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: 'warn',
          service: 'forgecore-config',
          message: 'Invalid environment variable values ignored; falling back to defaults for affected keys only.',
          invalidKeys,
        }),
      );
    }
    parsed = EnvSchema.safeParse(sanitized);
  }
  const data = parsed.success ? parsed.data : EnvSchema.parse({});
  const isProductionLike = data.NODE_ENV === 'staging' || data.NODE_ENV === 'production';

  const corsOrigins = data.CORS_ALLOWED_ORIGINS.split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  const webhookSecret = (
    data.FORGECORE_WEBHOOK_SECRET ||
    data.WEBHOOK_SIGNING_SECRET ||
    data.SUPABASE_SERVICE_ROLE_KEY ||
    'forgecore-dev-signing'
  ).trim();

  const workerId = data.WORKER_ID.trim() || `worker-${os.hostname()}-${process.pid}`;
  const workerCapabilities = data.WORKER_CAPABILITIES.split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const inProcessOutboxSweepEnabled = !['false', '0', 'no'].includes(
    data.ENABLE_IN_PROCESS_OUTBOX_SWEEP.trim().toLowerCase(),
  );

  return {
    ...data,
    WORKER_ID: workerId,
    WORKER_DEVICE_ID: data.WORKER_DEVICE_ID.trim(),
    corsOrigins,
    isProductionLike,
    webhookSecret,
    inProcessOutboxSweepEnabled,
    workerCapabilities: workerCapabilities.length > 0 ? workerCapabilities : ['outbox', 'jobs'],
  };
}

const SECRET_KEY_PARTS = [
  'password',
  'secret',
  'token',
  'apikey',
  'api_key',
  'authorization',
  'credential',
  'service_role',
  'encryption_key',
  'smtp_pass',
  'app_password',
];

export function redactLogContext(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    const lower = k.toLowerCase();
    if (SECRET_KEY_PARTS.some((part) => lower.includes(part))) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = redactLogContext(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export function createStructuredLogger(service: string, minLevel: LogLevel = 'info') {
  const emit = (level: LogLevel, message: string, context: Record<string, unknown> = {}) => {
    if (LEVEL_RANK[level] < LEVEL_RANK[minLevel]) return;
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      service,
      message,
      ...redactLogContext(context),
    });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  };

  return {
    debug: (msg: string, ctx?: Record<string, unknown>) => emit('debug', msg, ctx),
    info: (msg: string, ctx?: Record<string, unknown>) => emit('info', msg, ctx),
    warn: (msg: string, ctx?: Record<string, unknown>) => emit('warn', msg, ctx),
    error: (msg: string, ctx?: Record<string, unknown>) => emit('error', msg, ctx),
  };
}
