import { z } from 'zod';

export type RuntimeEnv = 'development' | 'test' | 'staging' | 'production';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  CORS_ALLOWED_ORIGINS: z.string().default('http://localhost:3000,http://127.0.0.1:3000'),
  SUPABASE_URL: z.string().default(''),
  SUPABASE_ANON_KEY: z.string().default(''),
  SUPABASE_SERVICE_ROLE_KEY: z.string().default(''),
  VITE_SUPABASE_URL: z.string().default(''),
  VITE_SUPABASE_ANON_KEY: z.string().default(''),
  DATABASE_URL: z.string().default(''),
  FORGECORE_WEBHOOK_SECRET: z.string().default(''),
  FORGECORE_ENCRYPTION_KEY: z.string().default(''),
  RESEND_API_KEY: z.string().default(''),
  EMAIL_FROM: z.string().default('ForgeCore <noreply@example.com>'),
  GMAIL_USER: z.string().default(''),
  GMAIL_APP_PASSWORD: z.string().default(''),
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.string().default(''),
  SMTP_SECURE: z.string().default(''),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  WORKER_ID: z.string().default('worker-local-1'),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(200).max(60000).default(2000),
  WORKER_LEASE_SECONDS: z.coerce.number().int().min(5).max(3600).default(30),
  WORKER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
});

export type ForgeCoreConfig = z.infer<typeof EnvSchema> & {
  corsOrigins: string[];
  isProductionLike: boolean;
};

export class ConfigurationError extends Error {
  readonly missingOrInvalid: string[];
  constructor(message: string, missingOrInvalid: string[]) {
    super(message);
    this.name = 'ConfigurationError';
    this.missingOrInvalid = missingOrInvalid;
  }
}

const PLACEHOLDER_PATTERNS = [
  'your-project-ref',
  'placeholder',
  'replace-with-',
];

function isPlaceholder(value: string): boolean {
  const lower = value.toLowerCase();
  return PLACEHOLDER_PATTERNS.some((p) => lower.includes(p));
}

export function loadConfig(env: Record<string, string | undefined> = process.env): ForgeCoreConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new ConfigurationError(`Invalid environment configuration: ${issues.join('; ')}`, issues);
  }

  const data = parsed.data;
  const isProductionLike = data.NODE_ENV === 'staging' || data.NODE_ENV === 'production';

  if (isProductionLike) {
    const missing: string[] = [];
    if (!data.SUPABASE_URL || isPlaceholder(data.SUPABASE_URL)) missing.push('SUPABASE_URL');
    if (!data.SUPABASE_ANON_KEY || isPlaceholder(data.SUPABASE_ANON_KEY)) missing.push('SUPABASE_ANON_KEY');
    if (!data.SUPABASE_SERVICE_ROLE_KEY || isPlaceholder(data.SUPABASE_SERVICE_ROLE_KEY)) {
      missing.push('SUPABASE_SERVICE_ROLE_KEY');
    }
    if (!data.FORGECORE_WEBHOOK_SECRET || data.FORGECORE_WEBHOOK_SECRET.length < 32 || isPlaceholder(data.FORGECORE_WEBHOOK_SECRET)) {
      missing.push('FORGECORE_WEBHOOK_SECRET (32+ chars)');
    }
    if (!data.FORGECORE_ENCRYPTION_KEY || data.FORGECORE_ENCRYPTION_KEY.length < 32 || isPlaceholder(data.FORGECORE_ENCRYPTION_KEY)) {
      missing.push('FORGECORE_ENCRYPTION_KEY (32+ chars)');
    }
    if (missing.length > 0) {
      throw new ConfigurationError(
        `Missing or placeholder required configuration for ${data.NODE_ENV}: ${missing.join(', ')}`,
        missing,
      );
    }
  }

  const corsOrigins = data.CORS_ALLOWED_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    ...data,
    corsOrigins,
    isProductionLike,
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

export function redactSensitiveFields(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    const lower = k.toLowerCase();
    if (SECRET_KEY_PARTS.some((part) => lower.includes(part))) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = redactSensitiveFields(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export function createStructuredLogger(service: string, minLevel: LogLevel = 'info') {
  const emit = (level: LogLevel, message: string, context: Record<string, unknown> = {}) => {
    if (LEVEL_RANK[level] < LEVEL_RANK[minLevel]) return;
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      service,
      message,
      ...redactSensitiveFields(context),
    };
    const line = JSON.stringify(entry);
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
