import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import {
  getSupabaseAdmin,
  getSupabaseUrlValidationError,
  isSupabaseServerConfigured,
} from '../lib/supabase-admin.ts';
import { createTraceContext, runWithTraceContext } from '../core/telemetry.ts';

export interface AuthenticatedUser {
  uid: string;
  email: string;
  name?: string;
  emailVerified?: boolean;
}

export interface ApiKeyAuthContext {
  id: number;
  organizationId: number;
  name: string;
  keyPrefix: string;
  permissions: string[];
  createdByUid: string;
}

export interface TenantContext {
  organizationId: number;
  organizationSlug: string;
  organizationName: string;
  userId: number;
  membershipId: number;
  roleKeys: string[];
  permissions: string[];
}

export interface AuthRequest extends Request {
  correlationId?: string;
  traceId?: string;
  spanId?: string;
  traceparent?: string;
  user?: AuthenticatedUser;
  authToken?: string;
  authTokenHash?: string;
  internalUserId?: number;
  apiKeyAuth?: ApiKeyAuthContext;
  tenant?: TenantContext;
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

export function generateTenantApiKey(): {
  rawKey: string;
  prefix: string;
  hash: string;
} {
  const secretPart = crypto.randomBytes(24).toString('base64url');
  const rawKey = `fc_live_${secretPart}`;
  return {
    rawKey,
    prefix: rawKey.slice(0, 16),
    hash: hashApiKey(rawKey),
  };
}

export function attachCorrelationId(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void {
  const headerVal = req.headers['x-correlation-id'];
  const correlationId =
    typeof headerVal === 'string' && headerVal.trim() ? headerVal.trim() : crypto.randomUUID();
  const traceCtx = createTraceContext(req.headers['traceparent'], correlationId);

  req.correlationId = correlationId;
  req.traceId = traceCtx.traceId;
  req.spanId = traceCtx.spanId;
  req.traceparent = traceCtx.traceparent;

  res.setHeader('X-Correlation-Id', correlationId);
  res.setHeader('X-Trace-Id', traceCtx.traceId);
  res.setHeader('traceparent', traceCtx.traceparent);

  runWithTraceContext(traceCtx, () => next());
}

export function sendApiError(
  res: Response,
  status: number,
  code: string,
  message: string,
  correlationId?: string,
): void {
  res.status(status).json({
    error: {
      code,
      message,
      correlation_id: correlationId ?? 'unknown',
    },
  });
}

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  if (!isSupabaseServerConfigured()) {
    const urlErr = getSupabaseUrlValidationError();
    const message =
      urlErr && !urlErr.includes('missing')
        ? urlErr
        : 'Supabase environment variables (SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY) are not configured yet.';
    sendApiError(res, 503, 'SUPABASE_NOT_CONFIGURED', message, req.correlationId);
    return;
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    sendApiError(res, 401, 'UNAUTHORIZED', 'Missing Bearer authentication token.', req.correlationId);
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    sendApiError(res, 401, 'UNAUTHORIZED', 'Empty authentication token.', req.correlationId);
    return;
  }

  try {
    const supabase = getSupabaseAdmin();

    // Support scoped tenant API keys (fc_live_...)
    if (token.startsWith('fc_live_')) {
      const keyHash = hashApiKey(token);
      const { data: keyRow, error: keyErr } = await supabase
        .from('tenant_api_keys')
        .select('*')
        .eq('key_hash', keyHash)
        .is('revoked_at', null)
        .maybeSingle();

      if (keyErr || !keyRow) {
        sendApiError(res, 401, 'INVALID_TOKEN', 'Invalid or revoked API key.', req.correlationId);
        return;
      }

      const perms = Array.isArray(keyRow.permissions_json)
        ? keyRow.permissions_json.map((p: unknown) => String(p))
        : [];

      req.apiKeyAuth = {
        id: Number(keyRow.id),
        organizationId: Number(keyRow.organization_id),
        name: String(keyRow.name),
        keyPrefix: String(keyRow.key_prefix),
        permissions: perms,
        createdByUid: String(keyRow.created_by_uid),
      };
      req.user = {
        uid: String(keyRow.created_by_uid),
        email: `apikey:${String(keyRow.key_prefix)}`,
        name: String(keyRow.name),
      };

      void supabase
        .from('tenant_api_keys')
        .update({ last_used_at: new Date().toISOString() })
        .eq('id', keyRow.id)
        .then(() => undefined);

      next();
      return;
    }

    const tokenHash = hashApiKey(token);
    let revokedRow: { id?: unknown } | null = null;
    try {
      const { data, error: revokedErr } = await supabase
        .from('revoked_sessions')
        .select('id')
        .eq('token_hash', tokenHash)
        .gt('expires_at', new Date().toISOString())
        .maybeSingle();
      if (revokedErr) {
        console.error('Session revocation check failed:', revokedErr);
        sendApiError(
          res,
          503,
          'SESSION_VERIFICATION_UNAVAILABLE',
          'Unable to verify session revocation state.',
          req.correlationId,
        );
        return;
      }
      revokedRow = data;
    } catch (revokedExc) {
      console.error('Session revocation check threw error:', revokedExc);
      sendApiError(
        res,
        503,
        'SESSION_VERIFICATION_UNAVAILABLE',
        'Unable to verify session revocation state.',
        req.correlationId,
      );
      return;
    }

    if (revokedRow) {
      sendApiError(res, 401, 'TOKEN_REVOKED', 'Session token has been revoked.', req.correlationId);
      return;
    }

    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) {
      sendApiError(res, 401, 'INVALID_TOKEN', 'Invalid or expired Supabase session.', req.correlationId);
      return;
    }

    const emailVerified = Boolean(data.user.email_confirmed_at || data.user.confirmed_at);
    if (!emailVerified) {
      sendApiError(
        res,
        403,
        'EMAIL_NOT_VERIFIED',
        'Email verification is required before accessing your workspace.',
        req.correlationId,
      );
      return;
    }

    const meta = data.user.user_metadata as Record<string, unknown> | undefined;
    const rawName =
      typeof meta?.full_name === 'string'
        ? meta.full_name
        : typeof meta?.name === 'string'
          ? meta.name
          : undefined;

    req.authToken = token;
    req.authTokenHash = tokenHash;
    req.user = {
      uid: data.user.id,
      email: data.user.email ?? `${data.user.id}@users.local`,
      name: rawName,
      emailVerified: true,
    };
    next();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/Invalid supabaseUrl|SUPABASE_URL|not configured/i.test(msg)) {
      sendApiError(res, 503, 'SUPABASE_NOT_CONFIGURED', msg, req.correlationId);
      return;
    }
    console.error('Error verifying authentication credential:', error);
    sendApiError(res, 401, 'INVALID_TOKEN', 'Unable to verify authentication session.', req.correlationId);
  }
};
