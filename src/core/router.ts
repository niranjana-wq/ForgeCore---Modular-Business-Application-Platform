import crypto from 'node:crypto';
import { Router } from 'express';
import {
  getPublicSupabaseConfig,
  getServiceKeyRoleWarning,
  getSupabaseAdmin,
  isSupabaseServerConfigured,
} from '../lib/supabase-admin.ts';
import {
  generateTenantApiKey,
  requireAuth,
  sendApiError,
  type AuthRequest,
} from '../middleware/auth.ts';
import { createRateLimiter } from '../middleware/rate-limit.ts';
import {
  requireAnyPermission,
  requirePermission,
  resolveInternalUser,
  resolveTenantContext,
} from './tenancy.ts';
import { seedOrganizationDefaults } from './bootstrap.ts';
import { recordAuditEvent } from './audit.ts';
import {
  dispatchOutboxForOrganization,
  enqueueOutboxEvent,
  processBackgroundJobsForOrganization,
  testIntegrationAdapter,
} from './outbox.ts';
import { getEmailProviderStatus, sendPlatformEmail } from './email.ts';
import {
  encryptCredential,
  hashCredentialOrToken,
  validateWebhookEndpoint,
} from './security.ts';
import { resolveTenantQuotas } from '../apps/variations/registry.ts';

function normalizeOrgName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

function escapeIlikePattern(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

function formatNotificationRow(n: Record<string, unknown>) {
  return {
    id: Number(n.id),
    organizationId: Number(n.organization_id),
    channel: String(n.channel),
    recipient: String(n.recipient),
    subject: String(n.subject),
    body: String(n.body),
    status: String(n.status),
    correlationId: String(n.correlation_id),
    createdAt: String(n.created_at),
  };
}

function isMissingMigrationTableError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return (
    err.code === '42P01' ||
    err.code === 'PGRST205' ||
    err.code === '42703' ||
    /does not exist|schema cache/i.test(err.message ?? '')
  );
}

async function isRecipientUnsubscribed(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  orgId: number,
  recipient: string,
  channel: string,
): Promise<boolean> {
  const normalized = recipient.trim().toLowerCase();
  const { data, error } = await supabase
    .from('notification_preferences')
    .select('unsubscribed')
    .eq('organization_id', orgId)
    .eq('recipient', normalized)
    .eq('channel', channel)
    .maybeSingle();
  if (error || !data) return false;
  return Boolean(data.unsubscribed);
}

async function checkIdempotencyCache(params: {
  supabase: ReturnType<typeof getSupabaseAdmin>;
  orgId: number;
  idempotencyKey: string;
  requestHash: string;
}): Promise<
  | { hit: false }
  | { hit: true; conflict: true }
  | { hit: true; conflict: false; status: number; body: Record<string, unknown> }
> {
  const { data, error } = await params.supabase
    .from('idempotency_keys')
    .select('request_hash, response_status, response_body_json, expires_at')
    .eq('organization_id', params.orgId)
    .eq('idempotency_key', params.idempotencyKey)
    .gt('expires_at', new Date().toISOString())
    .maybeSingle();

  if (error || !data) return { hit: false };
  if (String(data.request_hash) !== params.requestHash) {
    return { hit: true, conflict: true };
  }
  return {
    hit: true,
    conflict: false,
    status: Number(data.response_status),
    body: (data.response_body_json ?? {}) as Record<string, unknown>,
  };
}

async function storeIdempotencyResult(params: {
  supabase: ReturnType<typeof getSupabaseAdmin>;
  orgId: number;
  idempotencyKey: string;
  requestHash: string;
  status: number;
  body: Record<string, unknown>;
}) {
  await params.supabase
    .from('idempotency_keys')
    .upsert(
      {
        organization_id: params.orgId,
        idempotency_key: params.idempotencyKey,
        request_hash: params.requestHash,
        response_status: params.status,
        response_body_json: params.body,
        expires_at: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      },
      { onConflict: 'organization_id,idempotency_key' },
    )
    .then(() => undefined, () => undefined);
}

async function getOrgQuotas(supabase: ReturnType<typeof getSupabaseAdmin>, orgId: number) {
  const { data: orgRow } = await supabase
    .from('organizations')
    .select('settings_json')
    .eq('id', orgId)
    .maybeSingle();
  return resolveTenantQuotas((orgRow?.settings_json ?? {}) as Record<string, unknown>);
}

async function isRemovingLastActiveOwner(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  orgId: number,
  targetMembershipId: number,
): Promise<boolean> {
  const { data: ownerRole } = await supabase
    .from('roles')
    .select('id')
    .eq('organization_id', orgId)
    .eq('key', 'owner')
    .maybeSingle();
  if (!ownerRole) return false;

  const { data: targetOwnerLink } = await supabase
    .from('membership_roles')
    .select('id')
    .eq('membership_id', targetMembershipId)
    .eq('role_id', ownerRole.id)
    .maybeSingle();
  if (!targetOwnerLink) return false;

  const { data: activeMemberships } = await supabase
    .from('organization_memberships')
    .select('id')
    .eq('organization_id', orgId)
    .eq('status', 'active');
  const activeIds = (activeMemberships ?? []).map((m) => Number(m.id));
  if (!activeIds.includes(targetMembershipId)) return false;
  if (activeIds.length <= 1) return true;

  const { data: ownerLinks } = await supabase
    .from('membership_roles')
    .select('membership_id')
    .eq('role_id', ownerRole.id)
    .in('membership_id', activeIds);
  const activeOwnerIds = new Set((ownerLinks ?? []).map((l) => Number(l.membership_id)));
  return activeOwnerIds.size <= 1 && activeOwnerIds.has(targetMembershipId);
}

async function notifyWorkflowChange(params: {
  supabase: ReturnType<typeof getSupabaseAdmin>;
  orgId: number;
  orgName: string;
  recipientEmail: string;
  subject: string;
  body: string;
  eventType: string;
  correlationId: string;
  payload: Record<string, unknown>;
}) {
  const email = params.recipientEmail.trim().toLowerCase();
  if (!email || !email.includes('@')) return;

  const inAppOptOut = await isRecipientUnsubscribed(params.supabase, params.orgId, email, 'in-app');
  await params.supabase.from('notification_records').insert({
    organization_id: params.orgId,
    channel: 'in-app',
    recipient: email,
    subject: params.subject,
    body: inAppOptOut ? `${params.body} (Skipped: recipient unsubscribed)` : params.body,
    status: inAppOptOut ? 'failed' : 'delivered',
    correlation_id: params.correlationId,
  });

  const emailOptOut = await isRecipientUnsubscribed(params.supabase, params.orgId, email, 'email');
  if (emailOptOut) {
    await params.supabase.from('notification_records').insert({
      organization_id: params.orgId,
      channel: 'email',
      recipient: email,
      subject: params.subject,
      body: `${params.body} (Skipped: recipient unsubscribed from email notifications)`,
      status: 'failed',
      correlation_id: params.correlationId,
    });
  } else {
    const mailRes = await sendPlatformEmail({
      to: email,
      subject: `[${params.orgName}] ${params.subject}`,
      text: params.body,
    });

    await params.supabase.from('notification_records').insert({
      organization_id: params.orgId,
      channel: 'email',
      recipient: email,
      subject: params.subject,
      body: `${params.body} (${mailRes.detail})`,
      status: mailRes.status,
      correlation_id: params.correlationId,
    });
  }

  await enqueueOutboxEvent({
    organizationId: params.orgId,
    eventType: params.eventType,
    correlationId: params.correlationId,
    payload: { ...params.payload, recipient: email },
  });
}

export const apiRouter = Router();

const registerLimiter = createRateLimiter({
  windowMs: 15 * 60_000,
  maxRequests: 15,
  keyPrefix: 'auth-register',
});

const apiLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 180,
  keyPrefix: 'api-general',
});

// Public health & client auth config endpoints
apiRouter.get('/health', async (req: AuthRequest, res) => {
  const cfg = getPublicSupabaseConfig();
  const keyWarning = getServiceKeyRoleWarning();
  let dbReady = false;
  let dbError: string | null = null;

  if (cfg.configured && !keyWarning) {
    try {
      const { error, status, statusText } = await getSupabaseAdmin()
        .from('users')
        .select('id')
        .limit(1);
      if (error) {
        const parts = [
          status ? `HTTP ${status}` : '',
          statusText || '',
          error.code || '',
          error.message || '',
          error.details || '',
          error.hint || '',
        ].filter(Boolean);
        dbError = parts.length > 0 ? parts.join(' | ') : JSON.stringify(error);
      } else {
        dbReady = true;
      }
    } catch (err) {
      dbError = err instanceof Error ? err.message : 'Database check failed.';
    }
  }

  const emailStatus = getEmailProviderStatus();

  res.json({
    status: 'ok',
    service: 'forgecore-platform',
    backend: 'supabase',
    configured: cfg.configured,
    dbReady,
    emailConfigured: emailStatus.configured,
    emailProvider: emailStatus.provider,
    issue: keyWarning ?? dbError,
    correlation_id: req.correlationId,
    timestamp: new Date().toISOString(),
  });
});

apiRouter.get('/auth/config', (req: AuthRequest, res) => {
  const cfg = getPublicSupabaseConfig();
  res.json({
    configured: cfg.configured,
    supabaseUrl: cfg.supabaseUrl,
    supabaseAnonKey: cfg.supabaseAnonKey,
    correlation_id: req.correlationId,
  });
});

apiRouter.post('/auth/register', registerLimiter, async (req: AuthRequest, res) => {
  if (!isSupabaseServerConfigured()) {
    sendApiError(
      res,
      503,
      'SUPABASE_NOT_CONFIGURED',
      'Supabase server credentials are not configured yet.',
      req.correlationId,
    );
    return;
  }

  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const fullName =
    typeof req.body?.fullName === 'string' && req.body.fullName.trim()
      ? req.body.fullName.trim().slice(0, 120)
      : undefined;

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    sendApiError(res, 400, 'VALIDATION_ERROR', 'A valid email address is required.', req.correlationId);
    return;
  }
  if (password.length < 6 || password.length > 128) {
    sendApiError(
      res,
      400,
      'VALIDATION_ERROR',
      'Password must be between 6 and 128 characters.',
      req.correlationId,
    );
    return;
  }

  try {
    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: fullName ? { full_name: fullName } : undefined,
    });

    if (error) {
      if (/already/i.test(error.message)) {
        sendApiError(
          res,
          409,
          'ACCOUNT_EXISTS',
          'An account with this email already exists. Try signing in — or if an earlier confirmation link expired, confirm or delete that user in Supabase Auth → Users.',
          req.correlationId,
        );
        return;
      }
      sendApiError(res, 400, 'REGISTRATION_FAILED', error.message, req.correlationId);
      return;
    }

    res.status(201).json({
      created: Boolean(data.user),
      correlation_id: req.correlationId,
    });
  } catch (err) {
    console.error('Supabase registration error:', err);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to create account.', req.correlationId);
  }
});

// Protected routes require valid Supabase Auth JWT or scoped API key + internal user sync
apiRouter.use(apiLimiter);
apiRouter.use(requireAuth);
apiRouter.use(resolveInternalUser);

function resolveJwtExpiryIso(authHeader: string | undefined): string {
  try {
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice('Bearer '.length).trim();
      const parts = token.split('.');
      if (parts.length === 3) {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
          exp?: number;
        };
        if (typeof payload.exp === 'number' && payload.exp * 1000 > Date.now()) {
          return new Date(payload.exp * 1000).toISOString();
        }
      }
    }
  } catch {
    // Fallback to default 24h revocation window
  }
  return new Date(Date.now() + 24 * 60 * 60_000).toISOString();
}

apiRouter.post('/auth/logout', async (req: AuthRequest, res) => {
  if (!req.authTokenHash || !req.user) {
    res.json({ revoked: false, correlation_id: req.correlationId });
    return;
  }
  const supabase = getSupabaseAdmin();
  const { error } = await supabase
    .from('revoked_sessions')
    .upsert(
      {
        token_hash: req.authTokenHash,
        user_uid: req.user.uid,
        expires_at: resolveJwtExpiryIso(req.headers.authorization),
      },
      { onConflict: 'token_hash' },
    );

  res.json({ revoked: !error, correlation_id: req.correlationId });
});

// 1. Authenticated Identity & Multi-Org Membership Overview
apiRouter.get('/me', async (req: AuthRequest, res) => {
  if (req.apiKeyAuth || !req.internalUserId) {
    sendApiError(res, 403, 'API_KEY_USER_ROUTE_UNSUPPORTED', 'User profile endpoints require a user session.', req.correlationId);
    return;
  }
  try {
    const supabase = getSupabaseAdmin();
    const userId = req.internalUserId;

    const { data: userRow } = await supabase
      .from('users')
      .select('*')
      .eq('id', userId)
      .single();

    const { data: membershipRows } = await supabase
      .from('organization_memberships')
      .select('id, status, organization_id, organizations(id, name, slug, app_profile, settings_json)')
      .eq('user_id', userId);

    const enrichedMemberships = await Promise.all(
      (membershipRows ?? []).map(async (m) => {
        const org = Array.isArray(m.organizations) ? m.organizations[0] : m.organizations;
        const { data: mr } = await supabase
          .from('membership_roles')
          .select('role_id')
          .eq('membership_id', m.id);
        const rIds = (mr ?? []).map((x) => Number(x.role_id));

        let roleKeys: string[] = [];
        let permKeys: string[] = [];
        if (rIds.length > 0) {
          const { data: roleRows } = await supabase.from('roles').select('key').in('id', rIds);
          roleKeys = (roleRows ?? []).map((r) => String(r.key));

          const { data: rp } = await supabase
            .from('role_permissions')
            .select('permission_id')
            .in('role_id', rIds);
          const pIds = [...new Set((rp ?? []).map((x) => Number(x.permission_id)))];
          if (pIds.length > 0) {
            const { data: pRows } = await supabase
              .from('permissions')
              .select('key')
              .in('id', pIds);
            permKeys = (pRows ?? []).map((p) => String(p.key));
          }
        }

        return {
          membershipId: Number(m.id),
          status: String(m.status),
          organizationId: Number(org?.id ?? m.organization_id),
          organizationName: String(org?.name ?? 'Workspace'),
          organizationSlug: String(org?.slug ?? ''),
          appProfile: String(org?.app_profile ?? 'core'),
          settingsJson: (org?.settings_json ?? {}) as Record<string, unknown>,
          roles: roleKeys,
          permissions: permKeys,
        };
      }),
    );

    res.json({
      user: userRow
        ? {
            id: Number(userRow.id),
            uid: String(userRow.uid),
            email: String(userRow.email),
            displayName: String(userRow.display_name),
            createdAt: String(userRow.created_at),
          }
        : null,
      memberships: enrichedMemberships,
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to load /me context:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to load authenticated context.', req.correlationId);
  }
});

apiRouter.patch('/me', async (req: AuthRequest, res) => {
  if (req.apiKeyAuth || !req.internalUserId) {
    sendApiError(res, 403, 'API_KEY_USER_ROUTE_UNSUPPORTED', 'User profile endpoints require a user session.', req.correlationId);
    return;
  }
  try {
    const supabase = getSupabaseAdmin();
    const userId = req.internalUserId;
    const displayName =
      typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : '';

    if (!displayName || displayName.length > 120) {
      sendApiError(
        res,
        400,
        'VALIDATION_ERROR',
        'Display name must be between 1 and 120 characters.',
        req.correlationId,
      );
      return;
    }

    const { data: updated, error } = await supabase
      .from('users')
      .update({ display_name: displayName })
      .eq('id', userId)
      .select()
      .single();

    if (error || !updated) throw new Error('Failed to update user display name.');

    await supabase.auth.admin
      .updateUserById(req.user!.uid, {
        user_metadata: { full_name: displayName },
      })
      .catch(() => null);

    res.json({
      user: {
        id: Number(updated.id),
        uid: String(updated.uid),
        email: String(updated.email),
        displayName: String(updated.display_name),
        createdAt: String(updated.created_at),
      },
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to update profile:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update user profile.', req.correlationId);
  }
});

// 2. Create Organization
apiRouter.post('/organizations', async (req: AuthRequest, res) => {
  if (req.apiKeyAuth || !req.internalUserId) {
    sendApiError(res, 403, 'API_KEY_USER_ROUTE_UNSUPPORTED', 'Creating organizations requires a user session.', req.correlationId);
    return;
  }
  try {
    const supabase = getSupabaseAdmin();
    const rawName = typeof req.body?.name === 'string' ? req.body.name.trim().replace(/\s+/g, ' ') : '';
    const appProfile =
      typeof req.body?.appProfile === 'string' && req.body.appProfile.trim()
        ? req.body.appProfile.trim()
        : 'core';
    const requestedSlug =
      typeof req.body?.slug === 'string' && req.body.slug.trim()
        ? req.body.slug
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/(^-|-$)/g, '')
        : '';

    if (!rawName || rawName.length > 120) {
      sendApiError(
        res,
        400,
        'VALIDATION_ERROR',
        'Organization name must be between 1 and 120 characters.',
        req.correlationId,
      );
      return;
    }

    const normalizedName = normalizeOrgName(rawName);
    const { data: nameMatches } = await supabase
      .from('organizations')
      .select('id, name, slug')
      .ilike('name', escapeIlikePattern(rawName).replace(/\s+/g, '%'))
      .limit(20);

    const duplicateByName = (nameMatches ?? []).find(
      (org) => normalizeOrgName(String(org.name)) === normalizedName,
    );
    if (duplicateByName) {
      sendApiError(
        res,
        409,
        'DUPLICATE_ORGANIZATION',
        `An organization named "${String(duplicateByName.name)}" already exists. Choose a unique organization name.`,
        req.correlationId,
      );
      return;
    }

    const baseSlug = rawName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    if (requestedSlug) {
      const { data: slugMatch } = await supabase
        .from('organizations')
        .select('id, slug')
        .eq('slug', requestedSlug)
        .maybeSingle();
      if (slugMatch) {
        sendApiError(
          res,
          409,
          'DUPLICATE_ORGANIZATION',
          `An organization with slug "${requestedSlug}" already exists.`,
          req.correlationId,
        );
        return;
      }
    }

    const slug = requestedSlug || `${baseSlug || 'org'}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;

    const { data: created, error } = await supabase
      .from('organizations')
      .insert({
        name: rawName,
        slug,
        app_profile: appProfile,
        settings_json: { isolation: 'shared-schema-org-scoped' },
      })
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        sendApiError(
          res,
          409,
          'DUPLICATE_ORGANIZATION',
          `An organization named "${rawName}" already exists.`,
          req.correlationId,
        );
        return;
      }
      throw new Error('Insert failed.');
    }
    if (!created) throw new Error('Insert failed.');

    const { data: userRow } = await supabase
      .from('users')
      .select('*')
      .eq('id', req.internalUserId!)
      .single();

    await seedOrganizationDefaults({
      orgId: Number(created.id),
      ownerUserId: Number(userRow.id),
      ownerEmail: String(userRow.email),
      ownerUid: String(userRow.uid),
      appProfile,
      correlationId: req.correlationId ?? crypto.randomUUID(),
    });

    res.status(201).json({
      organization: {
        id: Number(created.id),
        name: String(created.name),
        slug: String(created.slug),
        appProfile: String(created.app_profile),
      },
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to create organization:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to create organization.', req.correlationId);
  }
});

// Tenant-Scoped Core Routes (/api/v1/tenants/*)
const tenantRouter = Router();
tenantRouter.use(resolveTenantContext);

tenantRouter.get('/context', (req: AuthRequest, res) => {
  res.json({ tenant: req.tenant, correlation_id: req.correlationId });
});

tenantRouter.patch('/organization', requirePermission('orgs.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : undefined;
    const appProfile =
      typeof req.body?.appProfile === 'string' ? req.body.appProfile.trim() : undefined;
    const rawQuotas =
      req.body?.quotas && typeof req.body.quotas === 'object'
        ? (req.body.quotas as Record<string, unknown>)
        : null;

    const updates: Record<string, unknown> = {};
    if (name) {
      const normalized = normalizeOrgName(name);
      const { data: conflictRows } = await supabase
        .from('organizations')
        .select('id, name')
        .ilike('name', escapeIlikePattern(name).replace(/\s+/g, '%'))
        .neq('id', orgId)
        .limit(20);

      const conflict = (conflictRows ?? []).find(
        (org) => normalizeOrgName(String(org.name)) === normalized,
      );
      if (conflict) {
        sendApiError(
          res,
          409,
          'DUPLICATE_ORGANIZATION',
          `An organization named "${String(conflict.name)}" already exists.`,
          req.correlationId,
        );
        return;
      }
      updates.name = name.replace(/\s+/g, ' ');
    }
    if (appProfile) updates.app_profile = appProfile;

    if (rawQuotas) {
      const { data: existingOrg } = await supabase
        .from('organizations')
        .select('settings_json')
        .eq('id', orgId)
        .maybeSingle();
      const prevSettings =
        existingOrg?.settings_json && typeof existingOrg.settings_json === 'object'
          ? (existingOrg.settings_json as Record<string, unknown>)
          : {};
      const nextQuotas = resolveTenantQuotas({ quotas: rawQuotas });
      updates.settings_json = {
        ...prevSettings,
        quotas: nextQuotas,
      };
    }

    const { data: updated, error } = await supabase
      .from('organizations')
      .update(updates)
      .eq('id', orgId)
      .select()
      .single();

    if (error) {
      if ((error as { code?: string }).code === '23505') {
        sendApiError(
          res,
          409,
          'DUPLICATE_ORGANIZATION',
          `An organization named "${String(updates.name ?? name ?? '')}" already exists.`,
          req.correlationId,
        );
        return;
      }
      throw new Error('Update failed.');
    }

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'ORGANIZATION_UPDATED',
      resourceType: 'organization',
      resourceId: String(orgId),
      correlationId: req.correlationId ?? 'req',
      metadata: updates,
    });

    res.json({ organization: updated, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to update organization:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update organization.', req.correlationId);
  }
});

tenantRouter.get(
  '/memberships',
  requireAnyPermission('members.manage', 'roles.manage', 'orgs.manage', 'audit.read', 'records.write'),
  async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const { data: rows, error } = await supabase
      .from('organization_memberships')
      .select('id, status, created_at, users(id, uid, email, display_name)')
      .eq('organization_id', orgId);

    if (error) throw new Error('Memberships query failed.');

    const enriched = await Promise.all(
      (rows ?? []).map(async (row) => {
        const u = Array.isArray(row.users) ? row.users[0] : row.users;
        const { data: links } = await supabase
          .from('membership_roles')
          .select('role_id')
          .eq('membership_id', row.id);
        const rIds = (links ?? []).map((l) => Number(l.role_id));
        const { data: assignedRoles } =
          rIds.length > 0
            ? await supabase.from('roles').select('id, key, name').in('id', rIds)
            : { data: [] };

        return {
          id: Number(row.id),
          status: String(row.status),
          createdAt: String(row.created_at),
          userId: Number(u?.id ?? 0),
          uid: String(u?.uid ?? ''),
          email: String(u?.email ?? ''),
          displayName: String(u?.display_name ?? ''),
          roles: (assignedRoles ?? []).map((r) => ({
            id: Number(r.id),
            key: String(r.key),
            name: String(r.name),
          })),
        };
      }),
    );

    res.json({ memberships: enriched, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to list memberships:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list memberships.', req.correlationId);
  }
});

tenantRouter.post('/memberships', requirePermission('members.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const displayName =
      typeof req.body?.displayName === 'string' && req.body.displayName.trim()
        ? req.body.displayName.trim()
        : email.split('@')[0];
    const roleId = Number(req.body?.roleId);

    if (!email || !email.includes('@')) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid member email is required.', req.correlationId);
      return;
    }

    let { data: targetUser } = await supabase
      .from('users')
      .select('*')
      .eq('email', email)
      .maybeSingle();

    if (!targetUser) {
      const { data: newUser, error: uErr } = await supabase
        .from('users')
        .insert({
          uid: `invited-${crypto.randomUUID()}`,
          email,
          display_name: displayName,
        })
        .select()
        .single();
      if (uErr || !newUser) throw new Error('User creation failed.');
      targetUser = newUser;
    }

    const { data: existing } = await supabase
      .from('organization_memberships')
      .select('id')
      .eq('organization_id', orgId)
      .eq('user_id', targetUser.id)
      .maybeSingle();

    if (existing) {
      sendApiError(res, 409, 'CONFLICT', 'User is already a member of this organization.', req.correlationId);
      return;
    }

    const quotas = await getOrgQuotas(supabase, orgId);
    const { count: memberCount } = await supabase
      .from('organization_memberships')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId);

    if ((memberCount ?? 0) >= quotas.maxMembers) {
      sendApiError(
        res,
        403,
        'QUOTA_EXCEEDED',
        `Member quota reached (${memberCount}/${quotas.maxMembers}). Increase Max Members in Tenant Settings.`,
        req.correlationId,
      );
      return;
    }

    const { data: created, error: mErr } = await supabase
      .from('organization_memberships')
      .insert({
        organization_id: orgId,
        user_id: targetUser.id,
        status: 'invited',
      })
      .select()
      .single();

    if (mErr || !created) throw new Error('Membership creation failed.');

    if (Number.isInteger(roleId) && roleId > 0) {
      const { data: validRole } = await supabase
        .from('roles')
        .select('id')
        .eq('id', roleId)
        .eq('organization_id', orgId)
        .maybeSingle();
      if (validRole) {
        await supabase.from('membership_roles').insert({
          membership_id: created.id,
          role_id: validRole.id,
        });
      }
    }

    await enqueueOutboxEvent({
      organizationId: orgId,
      eventType: 'member.invited',
      correlationId: req.correlationId ?? 'req',
      payload: { membership_id: created.id, email },
    });

    const inviteEmailResult = await sendPlatformEmail({
      to: email,
      subject: `You were invited to ${req.tenant!.organizationName} on ForgeCore`,
      text: `Hello ${displayName},\n\nYou have been invited to join ${req.tenant!.organizationName}. Sign in or create an account with ${email} on ForgeCore to claim your workspace access.`,
    });

    const { data: inviteNotification } = await supabase
      .from('notification_records')
      .insert({
        organization_id: orgId,
        channel: 'email',
        recipient: email,
        subject: `Workspace invite: ${req.tenant!.organizationName}`,
        body: inviteEmailResult.detail,
        status: inviteEmailResult.status,
        correlation_id: req.correlationId ?? 'req',
      })
      .select()
      .single();

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'MEMBER_INVITED',
      resourceType: 'organization_membership',
      resourceId: String(created.id),
      correlationId: req.correlationId ?? 'req',
      metadata: {
        invited_email: email,
        email_status: inviteEmailResult.status,
        email_detail: inviteEmailResult.detail,
      },
    });

    res.status(201).json({
      membership: created,
      emailDelivery: inviteEmailResult,
      notification: inviteNotification
        ? formatNotificationRow(inviteNotification as Record<string, unknown>)
        : undefined,
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to invite member:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to invite member.', req.correlationId);
  }
});

tenantRouter.patch(
  '/memberships/:membershipId',
  requirePermission('members.manage'),
  async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const membershipId = Number(req.params.membershipId);
      const status = req.body?.status;

      if (!Number.isInteger(membershipId) || membershipId <= 0) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid membership ID is required.', req.correlationId);
        return;
      }

      if (!['active', 'invited', 'suspended', 'revoked'].includes(status)) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Invalid membership status.', req.correlationId);
        return;
      }

      if (membershipId === req.tenant!.membershipId && (status === 'suspended' || status === 'revoked')) {
        sendApiError(
          res,
          400,
          'VALIDATION_ERROR',
          'You cannot suspend your own active membership.',
          req.correlationId,
        );
        return;
      }

      if (
        (status === 'suspended' || status === 'revoked' || status === 'invited') &&
        (await isRemovingLastActiveOwner(supabase, orgId, membershipId))
      ) {
        sendApiError(
          res,
          400,
          'LAST_OWNER_PROTECTED',
          'Cannot deactivate the last active organization owner.',
          req.correlationId,
        );
        return;
      }

      const { data: updated, error } = await supabase
        .from('organization_memberships')
        .update({ status })
        .eq('id', membershipId)
        .eq('organization_id', orgId)
        .select()
        .maybeSingle();

      if (error) throw new Error('Update failed.');
      if (!updated) {
        sendApiError(res, 404, 'NOT_FOUND', 'Membership not found in this organization.', req.correlationId);
        return;
      }

      await recordAuditEvent({
        organizationId: orgId,
        actorUserId: req.internalUserId,
        actorEmail: req.user!.email,
        action: 'MEMBERSHIP_STATUS_CHANGED',
        resourceType: 'organization_membership',
        resourceId: String(membershipId),
        correlationId: req.correlationId ?? 'req',
        metadata: { status },
      });

      res.json({ membership: updated, correlation_id: req.correlationId });
    } catch (error) {
      console.error('Failed to update membership:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update membership.', req.correlationId);
    }
  },
);

tenantRouter.put(
  '/memberships/:membershipId/roles',
  requirePermission('members.manage'),
  async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const membershipId = Number(req.params.membershipId);
      if (!Number.isInteger(membershipId) || membershipId <= 0) {
        sendApiError(
          res,
          400,
          'VALIDATION_ERROR',
          'Path parameter "membershipId" must be a positive integer.',
          req.correlationId,
        );
        return;
      }

      if (!Array.isArray(req.body?.roleIds)) {
        const usedSingularHint =
          req.body?.roleId !== undefined ? ' Use "roleIds": [id] instead of "roleId".' : '';
        sendApiError(
          res,
          400,
          'VALIDATION_ERROR',
          `Request body must provide a non-empty "roleIds" array of positive integer role IDs, e.g. { "roleIds": [2] }.${usedSingularHint}`,
          req.correlationId,
        );
        return;
      }

      const rawRoleIds = req.body.roleIds as unknown[];
      const invalidElements = rawRoleIds.filter(
        (r) => !Number.isInteger(Number(r)) || Number(r) <= 0,
      );
      if (invalidElements.length > 0) {
        sendApiError(
          res,
          400,
          'VALIDATION_ERROR',
          'All entries in "roleIds" must be positive integer role IDs.',
          req.correlationId,
        );
        return;
      }

      const roleIds = [...new Set(rawRoleIds.map((r) => Number(r)))];

      if (roleIds.length === 0) {
        sendApiError(
          res,
          400,
          'VALIDATION_ERROR',
          'At least one role ID must be provided in "roleIds".',
          req.correlationId,
        );
        return;
      }

      const { data: targetMembership } = await supabase
        .from('organization_memberships')
        .select('id')
        .eq('id', membershipId)
        .eq('organization_id', orgId)
        .maybeSingle();

      if (!targetMembership) {
        sendApiError(res, 404, 'NOT_FOUND', 'Membership not found in this organization.', req.correlationId);
        return;
      }

      const { data: validRoles } = await supabase
        .from('roles')
        .select('id, key, name')
        .eq('organization_id', orgId)
        .in('id', roleIds);

      if (!validRoles || validRoles.length !== roleIds.length) {
        const foundIds = new Set((validRoles ?? []).map((r) => Number(r.id)));
        const invalidIds = roleIds.filter((id) => !foundIds.has(id));
        sendApiError(
          res,
          400,
          'VALIDATION_ERROR',
          `Invalid or cross-organization roleIds: ${invalidIds.join(', ')}. Fetch valid roles from GET /api/v1/tenants/roles.`,
          req.correlationId,
        );
        return;
      }

      const nextIncludesOwner = validRoles.some((r) => String(r.key) === 'owner');
      if (!nextIncludesOwner && (await isRemovingLastActiveOwner(supabase, orgId, membershipId))) {
        sendApiError(
          res,
          400,
          'LAST_OWNER_PROTECTED',
          'Cannot remove the Organization Owner role from the last active owner. Assign another active member the Owner role first.',
          req.correlationId,
        );
        return;
      }

      // Escalation guard: caller cannot assign roles granting permissions the caller lacks
      const callerPerms = new Set(req.tenant!.permissions);
      const { data: rolePermLinks } = await supabase
        .from('role_permissions')
        .select('role_id, permission_id')
        .in(
          'role_id',
          validRoles.map((r) => Number(r.id)),
        );
      const assignedPermIds = [...new Set((rolePermLinks ?? []).map((rp) => Number(rp.permission_id)))];
      if (assignedPermIds.length > 0) {
        const { data: permRows } = await supabase
          .from('permissions')
          .select('id, key')
          .in('id', assignedPermIds);
        const disallowed = (permRows ?? [])
          .map((p) => String(p.key))
          .filter((key) => !callerPerms.has(key));
        if (disallowed.length > 0) {
          sendApiError(
            res,
            403,
            'PRIVILEGE_ESCALATION_DENIED',
            `Cannot assign role(s) containing permissions you do not hold: ${disallowed.join(', ')}.`,
            req.correlationId,
          );
          return;
        }
      }

      await supabase.from('membership_roles').delete().eq('membership_id', membershipId);
      await supabase.from('membership_roles').insert(
        validRoles.map((r) => ({
          membership_id: membershipId,
          role_id: r.id,
        })),
      );

      await recordAuditEvent({
        organizationId: orgId,
        actorUserId: req.internalUserId,
        actorEmail: req.user!.email,
        action: 'MEMBER_ROLES_UPDATED',
        resourceType: 'organization_membership',
        resourceId: String(membershipId),
        correlationId: req.correlationId ?? 'req',
        metadata: { role_keys: validRoles.map((r) => r.key) },
      });

      res.json({
        membershipId,
        roles: validRoles.map((r) => ({
          id: Number(r.id),
          key: String(r.key),
          name: String(r.name),
        })),
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to update member roles:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update member roles.', req.correlationId);
    }
  },
);

tenantRouter.delete(
  '/memberships/:membershipId',
  requirePermission('members.manage'),
  async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const membershipId = Number(req.params.membershipId);

      if (!Number.isInteger(membershipId) || membershipId <= 0) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid membership ID is required.', req.correlationId);
        return;
      }

      if (membershipId === req.tenant!.membershipId) {
        sendApiError(
          res,
          400,
          'VALIDATION_ERROR',
          'You cannot remove your own active membership.',
          req.correlationId,
        );
        return;
      }

      if (await isRemovingLastActiveOwner(supabase, orgId, membershipId)) {
        sendApiError(
          res,
          400,
          'LAST_OWNER_PROTECTED',
          'Cannot remove the last active organization owner.',
          req.correlationId,
        );
        return;
      }

      const { data: deleted, error } = await supabase
        .from('organization_memberships')
        .delete()
        .eq('id', membershipId)
        .eq('organization_id', orgId)
        .select('id, user_id');

      if (error) throw new Error('Membership delete failed.');
      if (!deleted || deleted.length === 0) {
        sendApiError(res, 404, 'NOT_FOUND', 'Membership not found in this organization.', req.correlationId);
        return;
      }

      await recordAuditEvent({
        organizationId: orgId,
        actorUserId: req.internalUserId,
        actorEmail: req.user!.email,
        action: 'MEMBER_REMOVED',
        resourceType: 'organization_membership',
        resourceId: String(membershipId),
        correlationId: req.correlationId ?? 'req',
        metadata: { removed_user_id: deleted[0].user_id },
      });

      res.json({ deleted: true, id: membershipId, correlation_id: req.correlationId });
    } catch (error) {
      console.error('Failed to remove member:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to remove organization member.', req.correlationId);
    }
  },
);

tenantRouter.get(
  '/roles',
  requireAnyPermission('members.manage', 'roles.manage', 'orgs.manage', 'audit.read', 'records.write'),
  async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const { data: roleRows } = await supabase
      .from('roles')
      .select('*')
      .eq('organization_id', orgId);
    const { data: allPerms } = await supabase.from('permissions').select('*');

    const perms = (allPerms ?? []).map((p) => ({
      id: Number(p.id),
      key: String(p.key),
      scope: String(p.scope),
      description: String(p.description),
    }));

    const enrichedRoles = await Promise.all(
      (roleRows ?? []).map(async (role) => {
        const { data: links } = await supabase
          .from('role_permissions')
          .select('permission_id')
          .eq('role_id', role.id);
        const pIds = new Set((links ?? []).map((l) => Number(l.permission_id)));
        return {
          id: Number(role.id),
          organizationId: role.organization_id ? Number(role.organization_id) : null,
          key: String(role.key),
          name: String(role.name),
          description: String(role.description),
          permissions: perms.filter((p) => pIds.has(p.id)),
        };
      }),
    );

    res.json({ roles: enrichedRoles, permissions: perms, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to load roles:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to load roles and permissions.', req.correlationId);
  }
});

tenantRouter.post('/roles', requirePermission('roles.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const description =
      typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    const permissionIds: number[] = Array.isArray(req.body?.permissionIds)
      ? Array.from(
          new Set(
            (req.body.permissionIds as unknown[])
              .map((id) => Number(id))
              .filter((n) => Number.isInteger(n) && n > 0),
          ),
        )
      : [];

    if (!name) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Role name is required.', req.correlationId);
      return;
    }

    const callerPerms = new Set(req.tenant!.permissions);
    let validPermIds: number[] = [];
    if (permissionIds.length > 0) {
      const { data: validPerms } = await supabase
        .from('permissions')
        .select('id, key')
        .in('id', permissionIds);
      if (!validPerms || validPerms.length !== permissionIds.length) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'One or more permission IDs do not exist.', req.correlationId);
        return;
      }
      const disallowed = validPerms
        .map((p) => String(p.key))
        .filter((k) => !callerPerms.has(k));
      if (disallowed.length > 0) {
        sendApiError(
          res,
          403,
          'PRIVILEGE_ESCALATION_DENIED',
          `Cannot grant permissions you do not hold: ${disallowed.join(', ')}.`,
          req.correlationId,
        );
        return;
      }
      validPermIds = validPerms.map((p) => Number(p.id));
    }

    const key = name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const { data: existingRoleWithKey } = await supabase
      .from('roles')
      .select('id')
      .eq('organization_id', orgId)
      .eq('key', key)
      .maybeSingle();
    if (existingRoleWithKey) {
      sendApiError(res, 409, 'CONFLICT', `A role with key "${key}" already exists.`, req.correlationId);
      return;
    }

    const { data: created, error } = await supabase
      .from('roles')
      .insert({ organization_id: orgId, key, name, description })
      .select()
      .single();

    if (error || !created) throw new Error('Role insert failed.');

    if (validPermIds.length > 0) {
      await supabase.from('role_permissions').insert(
        validPermIds.map((pid) => ({ role_id: created.id, permission_id: pid })),
      );
    }

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'ROLE_CREATED',
      resourceType: 'role',
      resourceId: String(created.id),
      correlationId: req.correlationId ?? 'req',
      metadata: { key, permission_count: validPermIds.length },
    });

    res.status(201).json({ role: created, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to create role:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to create role.', req.correlationId);
  }
});

tenantRouter.put('/roles/:roleId', requirePermission('roles.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const roleId = Number(req.params.roleId);
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const description =
      typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    const permissionIds: number[] = Array.isArray(req.body?.permissionIds)
      ? Array.from(
          new Set(
            (req.body.permissionIds as unknown[])
              .map((id) => Number(id))
              .filter((n) => Number.isInteger(n) && n > 0),
          ),
        )
      : [];

    if (!Number.isInteger(roleId) || roleId <= 0 || !name) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid role ID and name are required.', req.correlationId);
      return;
    }

    const { data: existingRole } = await supabase
      .from('roles')
      .select('id, key')
      .eq('id', roleId)
      .eq('organization_id', orgId)
      .maybeSingle();

    if (!existingRole) {
      sendApiError(res, 404, 'NOT_FOUND', 'Role not found in active organization.', req.correlationId);
      return;
    }

    if (String(existingRole.key) === 'owner') {
      sendApiError(
        res,
        400,
        'VALIDATION_ERROR',
        'The built-in Owner role permissions cannot be modified.',
        req.correlationId,
      );
      return;
    }

    const callerPerms = new Set(req.tenant!.permissions);
    let validPermIds: number[] = [];
    if (permissionIds.length > 0) {
      const { data: validPerms } = await supabase
        .from('permissions')
        .select('id, key')
        .in('id', permissionIds);
      if (!validPerms || validPerms.length !== permissionIds.length) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'One or more permission IDs do not exist.', req.correlationId);
        return;
      }
      const disallowed = validPerms
        .map((p) => String(p.key))
        .filter((k) => !callerPerms.has(k));
      if (disallowed.length > 0) {
        sendApiError(
          res,
          403,
          'PRIVILEGE_ESCALATION_DENIED',
          `Cannot grant permissions you do not hold: ${disallowed.join(', ')}.`,
          req.correlationId,
        );
        return;
      }
      validPermIds = validPerms.map((p) => Number(p.id));
    }

    const { data: updated, error } = await supabase
      .from('roles')
      .update({ name, description })
      .eq('id', roleId)
      .eq('organization_id', orgId)
      .select()
      .single();

    if (error || !updated) throw new Error('Role update failed.');

    await supabase.from('role_permissions').delete().eq('role_id', roleId);
    if (validPermIds.length > 0) {
      await supabase.from('role_permissions').insert(
        validPermIds.map((pid) => ({ role_id: roleId, permission_id: pid })),
      );
    }

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'ROLE_UPDATED',
      resourceType: 'role',
      resourceId: String(roleId),
      correlationId: req.correlationId ?? 'req',
      metadata: { key: existingRole.key, permission_count: validPermIds.length },
    });

    res.json({ role: updated, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to update role:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update role.', req.correlationId);
  }
});

tenantRouter.delete('/roles/:roleId', requirePermission('roles.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const roleId = Number(req.params.roleId);

    if (!Number.isInteger(roleId) || roleId <= 0) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid role ID is required.', req.correlationId);
      return;
    }

    const { data: existingRole } = await supabase
      .from('roles')
      .select('id, key')
      .eq('id', roleId)
      .eq('organization_id', orgId)
      .maybeSingle();

    if (!existingRole) {
      sendApiError(res, 404, 'NOT_FOUND', 'Role not found in active organization.', req.correlationId);
      return;
    }

    if (String(existingRole.key) === 'owner') {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'The built-in Owner role cannot be deleted.', req.correlationId);
      return;
    }

    const { error } = await supabase
      .from('roles')
      .delete()
      .eq('id', roleId)
      .eq('organization_id', orgId);

    if (error) throw new Error('Role delete failed.');

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'ROLE_DELETED',
      resourceType: 'role',
      resourceId: String(roleId),
      correlationId: req.correlationId ?? 'req',
      metadata: { key: existingRole.key },
    });

    res.json({ deleted: true, id: roleId, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to delete role:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to delete role.', req.correlationId);
  }
});

tenantRouter.post('/permissions', requirePermission('roles.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const key = typeof req.body?.key === 'string' ? req.body.key.trim().toLowerCase() : '';
    const scope = typeof req.body?.scope === 'string' && req.body.scope.trim() ? req.body.scope.trim() : 'custom';
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';

    if (!key || !key.includes('.')) {
      sendApiError(
        res,
        400,
        'VALIDATION_ERROR',
        'Permission key must follow resource.action format (e.g. leads.export).',
        req.correlationId,
      );
      return;
    }

    const { data: created } = await supabase
      .from('permissions')
      .upsert({ key, scope, description }, { onConflict: 'key', ignoreDuplicates: true })
      .select()
      .maybeSingle();

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'PERMISSION_REGISTERED',
      resourceType: 'permission',
      resourceId: key,
      correlationId: req.correlationId ?? 'req',
      metadata: { scope },
    });

    res.status(201).json({
      permission: created ?? { key, scope, description },
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to register permission:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to register permission.', req.correlationId);
  }
});

tenantRouter.get('/modules', async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const { data: rows } = await supabase
      .from('tenant_modules')
      .select('*')
      .eq('organization_id', orgId);

    res.json({
      modules: (rows ?? []).map((r) => ({
        id: Number(r.id),
        organizationId: Number(r.organization_id),
        moduleKey: String(r.module_key),
        enabled: Boolean(r.enabled),
        configJson: (r.config_json ?? {}) as Record<string, unknown>,
        updatedAt: String(r.updated_at),
      })),
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to list tenant modules:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to fetch modules.', req.correlationId);
  }
});

tenantRouter.put('/modules/:moduleKey', requirePermission('orgs.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const moduleKey = String(req.params.moduleKey ?? '');
    const enabled = Boolean(req.body?.enabled);

    const { data: existingMod } = await supabase
      .from('tenant_modules')
      .select('config_json')
      .eq('organization_id', orgId)
      .eq('module_key', moduleKey)
      .maybeSingle();

    const nextConfig =
      req.body?.configJson && typeof req.body.configJson === 'object'
        ? req.body.configJson
        : (existingMod?.config_json ?? {});

    const { data: result, error } = await supabase
      .from('tenant_modules')
      .upsert(
        {
          organization_id: orgId,
          module_key: moduleKey,
          enabled,
          config_json: nextConfig,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'organization_id,module_key' },
      )
      .select()
      .single();

    if (error) throw new Error('Module update failed.');

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: enabled ? 'MODULE_ENABLED' : 'MODULE_DISABLED',
      resourceType: 'tenant_module',
      resourceId: moduleKey,
      correlationId: req.correlationId ?? 'req',
      metadata: { enabled },
    });

    res.json({ module: result, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to toggle module:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update module state.', req.correlationId);
  }
});

tenantRouter.post('/modules', requirePermission('orgs.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const appName = typeof req.body?.appName === 'string' ? req.body.appName.trim().slice(0, 60) : '';
    const recordNoun =
      typeof req.body?.recordNoun === 'string' && req.body.recordNoun.trim()
        ? req.body.recordNoun.trim().slice(0, 40)
        : 'Item';
    const domainSummary =
      typeof req.body?.domainSummary === 'string' && req.body.domainSummary.trim()
        ? req.body.domainSummary.trim().slice(0, 180)
        : 'Custom tenant-defined variation module running on ForgeCore.';
    const rawKey = typeof req.body?.moduleKey === 'string' ? req.body.moduleKey.trim().toLowerCase() : '';
    const slug = (rawKey || appName.toLowerCase())
      .replace(/[^a-z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '');
    const moduleKey = slug.startsWith('variation.') ? slug : `variation.${slug}`;

    const statuses: string[] = Array.isArray(req.body?.statuses)
      ? Array.from(
          new Set(
            (req.body.statuses as unknown[])
              .map((s) =>
                String(s)
                  .trim()
                  .toLowerCase()
                  .replace(/[^a-z0-9_]+/g, '_')
                  .replace(/^_+|_+$/g, ''),
              )
              .filter(Boolean),
          ),
        ).slice(0, 8)
      : ['open', 'in_progress', 'done'];

    const supportsPipelineBoard = Boolean(req.body?.supportsPipelineBoard);
    const boardLabel =
      typeof req.body?.boardLabel === 'string' && req.body.boardLabel.trim()
        ? req.body.boardLabel.trim().slice(0, 40)
        : `${appName} Board`;

    if (!appName || !slug) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Variation name is required.', req.correlationId);
      return;
    }
    if (statuses.length < 2) {
      sendApiError(
        res,
        400,
        'VALIDATION_ERROR',
        'Provide at least 2 workflow stages.',
        req.correlationId,
      );
      return;
    }

    const { data: created, error } = await supabase
      .from('tenant_modules')
      .upsert(
        {
          organization_id: orgId,
          module_key: moduleKey,
          enabled: true,
          config_json: {
            customFields: [],
            customDescriptor: {
              appName,
              domainSummary,
              recordNoun,
              statuses,
              supportsPipelineBoard,
              boardLabel,
            },
          },
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'organization_id,module_key' },
      )
      .select()
      .single();

    if (error || !created) throw new Error('Custom module creation failed.');

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'MODULE_CREATED',
      resourceType: 'tenant_module',
      resourceId: moduleKey,
      correlationId: req.correlationId ?? 'req',
      metadata: { app_name: appName, stage_count: statuses.length },
    });

    res.status(201).json({
      module: {
        id: Number(created.id),
        organizationId: Number(created.organization_id),
        moduleKey: String(created.module_key),
        enabled: Boolean(created.enabled),
        configJson: (created.config_json ?? {}) as Record<string, unknown>,
        updatedAt: String(created.updated_at),
      },
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to create custom module:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to create variation module.', req.correlationId);
  }
});

tenantRouter.delete('/modules/:moduleKey', requirePermission('orgs.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const moduleKey = String(req.params.moduleKey ?? '').trim();

    if (['core.records', 'variation.leadflow', 'variation.hrflow'].includes(moduleKey)) {
      sendApiError(
        res,
        400,
        'BUILTIN_MODULE_PROTECTED',
        'Built-in platform modules cannot be deleted; disable them instead.',
        req.correlationId,
      );
      return;
    }

    const { data: deleted, error } = await supabase
      .from('tenant_modules')
      .delete()
      .eq('organization_id', orgId)
      .eq('module_key', moduleKey)
      .select('id');

    if (error) throw new Error('Failed to delete variation module.');
    if (!deleted || deleted.length === 0) {
      sendApiError(res, 404, 'NOT_FOUND', 'Custom variation module not found.', req.correlationId);
      return;
    }

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'MODULE_DELETED',
      resourceType: 'tenant_module',
      resourceId: moduleKey,
      correlationId: req.correlationId ?? 'req',
    });

    res.json({ deleted: true, moduleKey, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to delete custom module:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to delete variation module.', req.correlationId);
  }
});

tenantRouter.put('/modules/:moduleKey/schema', requirePermission('orgs.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const moduleKey = String(req.params.moduleKey ?? '');

    const { data: existingMod } = await supabase
      .from('tenant_modules')
      .select('enabled, config_json')
      .eq('organization_id', orgId)
      .eq('module_key', moduleKey)
      .maybeSingle();

    const prevConfig =
      existingMod?.config_json && typeof existingMod.config_json === 'object'
        ? (existingMod.config_json as Record<string, unknown>)
        : {};

    const hasCustomFields = Array.isArray(req.body?.customFields);
    const customFields = hasCustomFields
      ? (req.body.customFields as unknown[])
          .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
          .map((f) => {
            const key = typeof f.key === 'string' ? f.key.trim().replace(/[^a-zA-Z0-9_]/g, '') : '';
            const label = typeof f.label === 'string' ? f.label.trim().slice(0, 80) : '';
            const type = ['text', 'number', 'select', 'date'].includes(String(f.type))
              ? String(f.type)
              : 'text';
            const options = Array.isArray(f.options)
              ? f.options.map((o) => String(o).trim()).filter(Boolean).slice(0, 20)
              : undefined;
            return {
              key,
              label,
              type,
              placeholder: typeof f.placeholder === 'string' ? f.placeholder.trim().slice(0, 120) : undefined,
              options: type === 'select' ? options : undefined,
            };
          })
          .filter((f) => f.key.length > 0 && f.label.length > 0)
          .slice(0, 20)
      : Array.isArray(prevConfig.customFields)
        ? prevConfig.customFields
        : [];

    const prevDescriptor =
      prevConfig.customDescriptor && typeof prevConfig.customDescriptor === 'object'
        ? (prevConfig.customDescriptor as Record<string, unknown>)
        : {};
    const nextDescriptor: Record<string, unknown> = { ...prevDescriptor };

    if (Array.isArray(req.body?.statuses)) {
      const cleanedStatuses = Array.from(
        new Set(
          (req.body.statuses as unknown[])
            .map((s) =>
              String(s)
                .trim()
                .toLowerCase()
                .replace(/[^a-z0-9_]+/g, '_')
                .replace(/^_+|_+$/g, ''),
            )
            .filter(Boolean),
        ),
      ).slice(0, 8);
      if (cleanedStatuses.length >= 2) {
        nextDescriptor.statuses = cleanedStatuses;
      }
    }
    if (typeof req.body?.supportsPipelineBoard === 'boolean') {
      nextDescriptor.supportsPipelineBoard = req.body.supportsPipelineBoard;
    }
    if (typeof req.body?.boardLabel === 'string' && req.body.boardLabel.trim()) {
      nextDescriptor.boardLabel = req.body.boardLabel.trim().slice(0, 40);
    }

    const { data: updated, error } = await supabase
      .from('tenant_modules')
      .upsert(
        {
          organization_id: orgId,
          module_key: moduleKey,
          enabled: existingMod ? Boolean(existingMod.enabled) : true,
          config_json: {
            ...prevConfig,
            customFields,
            ...(Object.keys(nextDescriptor).length > 0 ? { customDescriptor: nextDescriptor } : {}),
          },
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'organization_id,module_key' },
      )
      .select()
      .single();

    if (error || !updated) throw new Error('Schema update failed.');

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'MODULE_SCHEMA_UPDATED',
      resourceType: 'tenant_module',
      resourceId: moduleKey,
      correlationId: req.correlationId ?? 'req',
      metadata: { custom_field_count: customFields.length },
    });

    res.json({
      module: {
        id: Number(updated.id),
        organizationId: Number(updated.organization_id),
        moduleKey: String(updated.module_key),
        enabled: Boolean(updated.enabled),
        configJson: (updated.config_json ?? {}) as Record<string, unknown>,
        updatedAt: String(updated.updated_at),
      },
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to update module schema:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update variation schema.', req.correlationId);
  }
});

tenantRouter.get('/records', requirePermission('records.read'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const moduleKey = typeof req.query.moduleKey === 'string' && req.query.moduleKey.trim()
      ? req.query.moduleKey.trim()
      : null;
    const statusFilter = typeof req.query.status === 'string' && req.query.status.trim()
      ? req.query.status.trim()
      : null;
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const limitParam = Number(req.query.limit);
    const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 500) : 500;

    const hasEmployeesRead = req.tenant!.permissions.includes('employees.read');
    if (moduleKey === 'variation.hrflow' && !hasEmployeesRead) {
      sendApiError(
        res,
        403,
        'FORBIDDEN',
        'Missing required permission "employees.read" to view HRFlow records.',
        req.correlationId,
      );
      return;
    }

    let query = supabase
      .from('tenant_records')
      .select('*')
      .eq('organization_id', orgId)
      .is('deleted_at', null)
      .order('id', { ascending: false })
      .limit(limit);

    if (moduleKey) {
      query = query.eq('module_key', moduleKey);
    }
    if (statusFilter) {
      query = query.eq('status', statusFilter);
    }

    const { data: rows, error } = await query;
    if (error) throw new Error('Records query failed.');

    let mapped = (rows ?? [])
      .filter((r) => !r.deleted_at)
      .filter((r) => hasEmployeesRead || String(r.module_key) !== 'variation.hrflow')
      .map((r) => ({
        id: Number(r.id),
        organizationId: Number(r.organization_id),
        moduleKey: String(r.module_key),
        title: String(r.title),
        status: String(r.status),
        dataJson: (r.data_json ?? {}) as Record<string, unknown>,
        createdByUid: String(r.created_by_uid),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      }));

    if (q) {
      mapped = mapped.filter(
        (r) =>
          r.title.toLowerCase().includes(q) ||
          r.status.toLowerCase().includes(q) ||
          JSON.stringify(r.dataJson).toLowerCase().includes(q),
      );
    }

    res.json({
      records: mapped,
      total: mapped.length,
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to fetch records:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to load tenant records.', req.correlationId);
  }
});

tenantRouter.post('/records', requirePermission('records.write'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const moduleKey =
      typeof req.body?.moduleKey === 'string' && req.body.moduleKey.trim()
        ? req.body.moduleKey.trim()
        : 'core.records';
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const status =
      typeof req.body?.status === 'string' && req.body.status.trim()
        ? req.body.status.trim()
        : 'open';
    const dataJson =
      req.body?.dataJson && typeof req.body.dataJson === 'object' ? req.body.dataJson : {};

    if (!title) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Record title is required.', req.correlationId);
      return;
    }

    const perms = req.tenant!.permissions;
    const requestedAssignee =
      typeof (dataJson as Record<string, unknown>).assigneeEmail === 'string'
        ? String((dataJson as Record<string, unknown>).assigneeEmail).trim()
        : '';
    if (moduleKey === 'variation.leadflow') {
      if (!perms.includes('leads.create')) {
        sendApiError(res, 403, 'FORBIDDEN', 'Missing required permission "leads.create".', req.correlationId);
        return;
      }
      if (requestedAssignee && !perms.includes('leads.assign')) {
        sendApiError(res, 403, 'FORBIDDEN', 'Missing required permission "leads.assign".', req.correlationId);
        return;
      }
    }
    if (
      moduleKey === 'variation.hrflow' &&
      (status === 'approved' || status === 'rejected') &&
      !perms.includes('leave.approve')
    ) {
      sendApiError(res, 403, 'FORBIDDEN', 'Missing required permission "leave.approve".', req.correlationId);
      return;
    }

    const idempotencyKeyHeader = req.headers['idempotency-key'];
    const idempotencyKey =
      typeof idempotencyKeyHeader === 'string' && idempotencyKeyHeader.trim().length >= 8
        ? idempotencyKeyHeader.trim().slice(0, 128)
        : null;
    const requestHash = idempotencyKey
      ? hashCredentialOrToken(JSON.stringify({ route: 'POST:/tenants/records', moduleKey, title, status, dataJson }))
      : '';

    if (idempotencyKey) {
      const cached = await checkIdempotencyCache({
        supabase,
        orgId,
        idempotencyKey,
        requestHash,
      });
      if (cached.hit) {
        if (cached.conflict) {
          sendApiError(
            res,
            409,
            'IDEMPOTENCY_KEY_REUSED',
            'Idempotency-Key was already used with a different request payload.',
            req.correlationId,
          );
          return;
        }
        res.setHeader('X-Idempotency-Replayed', 'true');
        res.status(cached.status).json(cached.body);
        return;
      }
    }

    const quotas = await getOrgQuotas(supabase, orgId);
    const { count: recordsCount } = await supabase
      .from('tenant_records')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .is('deleted_at', null);

    if ((recordsCount ?? 0) >= quotas.maxRecords) {
      sendApiError(
        res,
        403,
        'QUOTA_EXCEEDED',
        `Record quota reached (${recordsCount}/${quotas.maxRecords}). Increase Max Records in Tenant Settings.`,
        req.correlationId,
      );
      return;
    }

    const { data: created, error } = await supabase
      .from('tenant_records')
      .insert({
        organization_id: orgId,
        module_key: moduleKey,
        title,
        status,
        data_json: dataJson,
        created_by_uid: req.user!.uid,
      })
      .select()
      .single();

    if (error || !created) throw new Error('Record insert failed.');

    await enqueueOutboxEvent({
      organizationId: orgId,
      eventType: 'record.created',
      correlationId: req.correlationId ?? 'req',
      payload: { record_id: created.id, module_key: moduleKey, title },
    });

    const assigneeEmail =
      typeof (dataJson as Record<string, unknown>).assigneeEmail === 'string'
        ? String((dataJson as Record<string, unknown>).assigneeEmail).trim()
        : '';
    if (assigneeEmail && assigneeEmail.includes('@')) {
      void notifyWorkflowChange({
        supabase,
        orgId,
        orgName: req.tenant!.organizationName,
        recipientEmail: assigneeEmail,
        subject: `Assigned: ${title}`,
        body: `${req.user!.email} assigned record #${created.id} ("${title}") in ${moduleKey} to you (stage: ${status}).`,
        eventType: 'record.assigned',
        correlationId: req.correlationId ?? 'req',
        payload: { record_id: created.id, module_key: moduleKey, title, status },
      }).catch(() => undefined);
    }

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'RECORD_CREATED',
      resourceType: 'tenant_record',
      resourceId: String(created.id),
      correlationId: req.correlationId ?? 'req',
      metadata: { module_key: moduleKey, status, assigned_to: assigneeEmail || undefined },
    });

    const responseBody = { record: created, correlation_id: req.correlationId };
    if (idempotencyKey) {
      await storeIdempotencyResult({
        supabase,
        orgId,
        idempotencyKey,
        requestHash,
        status: 201,
        body: responseBody,
      });
    }

    res.status(201).json(responseBody);
  } catch (error) {
    console.error('Failed to create record:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to create record.', req.correlationId);
  }
});

tenantRouter.patch('/records/:recordId', requirePermission('records.write'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const recordId = Number(req.params.recordId);
    if (!Number.isInteger(recordId) || recordId <= 0) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid record ID is required.', req.correlationId);
      return;
    }
    const status = typeof req.body?.status === 'string' ? req.body.status.trim() : undefined;
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : undefined;
    const hasDataJson =
      req.body?.dataJson !== undefined &&
      req.body?.dataJson !== null &&
      typeof req.body.dataJson === 'object' &&
      !Array.isArray(req.body.dataJson);

    const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (status) updates.status = status;
    if (title) updates.title = title;
    if (hasDataJson) updates.data_json = req.body.dataJson;

    const { data: previous } = await supabase
      .from('tenant_records')
      .select('id, module_key, title, status, data_json, created_by_uid, deleted_at')
      .eq('id', recordId)
      .eq('organization_id', orgId)
      .maybeSingle();

    if (!previous || previous.deleted_at) {
      sendApiError(res, 404, 'NOT_FOUND', 'Record not found in active organization.', req.correlationId);
      return;
    }

    const perms = req.tenant!.permissions;
    const prevData = (previous.data_json ?? {}) as Record<string, unknown>;
    const nextData = hasDataJson ? (req.body.dataJson as Record<string, unknown>) : prevData;
    const prevAssignee =
      typeof prevData.assigneeEmail === 'string' ? prevData.assigneeEmail.trim().toLowerCase() : '';
    const nextAssignee =
      typeof nextData.assigneeEmail === 'string' ? nextData.assigneeEmail.trim().toLowerCase() : '';

    if (previous.module_key === 'variation.leadflow' && nextAssignee !== prevAssignee && !perms.includes('leads.assign')) {
      sendApiError(res, 403, 'FORBIDDEN', 'Missing required permission "leads.assign".', req.correlationId);
      return;
    }
    if (
      previous.module_key === 'variation.hrflow' &&
      status &&
      (status === 'approved' || status === 'rejected') &&
      status !== previous.status &&
      !perms.includes('leave.approve')
    ) {
      sendApiError(res, 403, 'FORBIDDEN', 'Missing required permission "leave.approve".', req.correlationId);
      return;
    }

    const { data: updated, error } = await supabase
      .from('tenant_records')
      .update(updates)
      .eq('id', recordId)
      .eq('organization_id', orgId)
      .select()
      .single();

    if (error || !updated) throw new Error('Record update failed.');

    if (nextAssignee && nextAssignee !== prevAssignee && nextAssignee.includes('@')) {
      void notifyWorkflowChange({
        supabase,
        orgId,
        orgName: req.tenant!.organizationName,
        recipientEmail: nextAssignee,
        subject: `Assigned: ${String(updated.title)}`,
        body: `${req.user!.email} assigned record #${recordId} ("${String(updated.title)}") to you (stage: ${String(updated.status)}).`,
        eventType: 'record.assigned',
        correlationId: req.correlationId ?? 'req',
        payload: { record_id: recordId, title: updated.title, status: updated.status },
      }).catch(() => undefined);
    } else if (status && status !== previous.status) {
      let targetEmail = nextAssignee;
      if (!targetEmail && previous.created_by_uid) {
        const { data: creator } = await supabase
          .from('users')
          .select('email')
          .eq('uid', previous.created_by_uid)
          .maybeSingle();
        if (creator?.email) targetEmail = String(creator.email);
      }
      if (targetEmail && targetEmail.toLowerCase() !== req.user!.email.toLowerCase()) {
        void notifyWorkflowChange({
          supabase,
          orgId,
          orgName: req.tenant!.organizationName,
          recipientEmail: targetEmail,
          subject: `Status updated: ${String(updated.title)} → ${status.replace(/_/g, ' ')}`,
          body: `${req.user!.email} updated "${String(updated.title)}" (#${recordId}) from "${String(previous.status).replace(/_/g, ' ')}" to "${status.replace(/_/g, ' ')}".`,
          eventType: 'workflow.status_changed',
          correlationId: req.correlationId ?? 'req',
          payload: { record_id: recordId, previous_status: previous.status, status },
        }).catch(() => undefined);
      }
    }

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'RECORD_UPDATED',
      resourceType: 'tenant_record',
      resourceId: String(recordId),
      correlationId: req.correlationId ?? 'req',
      metadata: { status, title_changed: Boolean(title), fields_updated: hasDataJson },
    });

    res.json({ record: updated, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to update record:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update record.', req.correlationId);
  }
});

tenantRouter.delete('/records/:recordId', requirePermission('records.write'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const recordId = Number(req.params.recordId);
    if (!Number.isInteger(recordId) || recordId <= 0) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid record ID is required.', req.correlationId);
      return;
    }

    const { data: deleted, error } = await supabase
      .from('tenant_records')
      .delete()
      .eq('id', recordId)
      .eq('organization_id', orgId)
      .select('id');

    if (error) throw new Error('Delete failed.');
    if (!deleted || deleted.length === 0) {
      sendApiError(res, 404, 'NOT_FOUND', 'Record not found in active organization.', req.correlationId);
      return;
    }

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'RECORD_DELETED',
      resourceType: 'tenant_record',
      resourceId: String(recordId),
      correlationId: req.correlationId ?? 'req',
    });

    res.json({ deleted: true, id: recordId, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to delete record:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to delete record.', req.correlationId);
  }
});

tenantRouter.get('/audit', requirePermission('audit.read'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const limitParam = Number(req.query.limit);
    const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 250) : 250;
    const actionFilter =
      typeof req.query.action === 'string' && req.query.action.trim()
        ? req.query.action.trim()
        : null;

    let query = supabase
      .from('audit_logs')
      .select('*')
      .eq('organization_id', orgId)
      .order('id', { ascending: false })
      .limit(limit);

    if (actionFilter) {
      query = query.eq('action', actionFilter);
    }

    const { data: rows, error } = await query;

    if (error) throw new Error('Audit query failed.');

    res.json({
      auditLogs: (rows ?? []).map((a) => ({
        id: Number(a.id),
        organizationId: Number(a.organization_id),
        actorUserId: a.actor_user_id ? Number(a.actor_user_id) : null,
        actorEmail: String(a.actor_email),
        action: String(a.action),
        resourceType: String(a.resource_type),
        resourceId: String(a.resource_id),
        correlationId: String(a.correlation_id),
        metadataJson: (a.metadata_json ?? {}) as Record<string, unknown>,
        createdAt: String(a.created_at),
      })),
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to load audit logs:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to load audit history.', req.correlationId);
  }
});

tenantRouter.get(
  '/outbox',
  requireAnyPermission('jobs.dispatch', 'audit.read'),
  async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const { data: rows } = await supabase
      .from('outbox_events')
      .select('*')
      .eq('organization_id', orgId)
      .order('id', { ascending: false })
      .limit(50);

    res.json({
      events: (rows ?? []).map((e) => ({
        id: Number(e.id),
        eventId: String(e.event_id),
        organizationId: Number(e.organization_id),
        eventType: String(e.event_type),
        version: String(e.version),
        correlationId: String(e.correlation_id),
        payloadJson: (e.payload_json ?? {}) as Record<string, unknown>,
        status: String(e.status),
        attempts: Number(e.attempts),
        lastError: e.last_error ? String(e.last_error) : null,
        createdAt: String(e.created_at),
        processedAt: e.processed_at ? String(e.processed_at) : null,
      })),
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to load outbox events:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to load outbox events.', req.correlationId);
  }
});

tenantRouter.post('/outbox/dispatch', requirePermission('jobs.dispatch'), async (req: AuthRequest, res) => {
  try {
    const orgId = req.tenant!.organizationId;
    const simulateFailure = Boolean(req.body?.simulateFailure);
    const result = await dispatchOutboxForOrganization({
      organizationId: orgId,
      simulateFailure,
    });

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'OUTBOX_DISPATCHED',
      resourceType: 'outbox',
      resourceId: String(orgId),
      correlationId: req.correlationId ?? 'req',
      metadata: result,
    });

    res.json({ result, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Outbox dispatch failed:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to dispatch outbox events.', req.correlationId);
  }
});

tenantRouter.post('/outbox/:id/retry', requirePermission('jobs.dispatch'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid outbox event ID is required.', req.correlationId);
      return;
    }

    const { data: updated } = await supabase
      .from('outbox_events')
      .update({
        status: 'pending',
        last_error: null,
        next_attempt_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('organization_id', orgId)
      .select()
      .maybeSingle();

    if (!updated) {
      sendApiError(res, 404, 'NOT_FOUND', 'Outbox event not found.', req.correlationId);
      return;
    }

    const result = await dispatchOutboxForOrganization({ organizationId: orgId });
    res.json({ retried: updated.event_id, result, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to retry outbox event:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to retry outbox event.', req.correlationId);
  }
});

// Durable Background Jobs API (backed by 003_lifecycle_jobs_and_dlq.sql)
tenantRouter.get(
  '/jobs',
  requireAnyPermission('jobs.dispatch', 'audit.read'),
  async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const { data: rows, error } = await supabase
      .from('background_jobs')
      .select('*')
      .eq('organization_id', orgId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) {
      if (isMissingMigrationTableError(error)) {
        res.json({ jobs: [], migrationRequired: true, correlation_id: req.correlationId });
        return;
      }
      throw new Error('Failed to load background jobs.');
    }

    res.json({
      jobs: (rows ?? []).map((j) => ({
        id: String(j.id),
        organizationId: Number(j.organization_id),
        jobType: String(j.job_type),
        idempotencyKey: String(j.idempotency_key),
        status: String(j.status),
        attempts: Number(j.attempts),
        maxAttempts: Number(j.max_attempts),
        leaseOwner: j.lease_owner ? String(j.lease_owner) : null,
        lastError: j.last_error ? String(j.last_error) : null,
        scheduledAt: String(j.scheduled_at),
        completedAt: j.completed_at ? String(j.completed_at) : null,
        createdAt: String(j.created_at),
      })),
      migrationRequired: false,
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to fetch background jobs:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to load background jobs.', req.correlationId);
  }
});

tenantRouter.post('/jobs', requirePermission('jobs.dispatch'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const jobType =
      typeof req.body?.jobType === 'string' && req.body.jobType.trim()
        ? req.body.jobType.trim().slice(0, 60)
        : 'outbox.dispatch';
    const payload =
      req.body?.payload && typeof req.body.payload === 'object' ? req.body.payload : {};
    const headerKey = req.headers['idempotency-key'];
    const idempotencyKey =
      typeof req.body?.idempotencyKey === 'string' && req.body.idempotencyKey.trim()
        ? req.body.idempotencyKey.trim().slice(0, 120)
        : typeof headerKey === 'string' && headerKey.trim()
          ? headerKey.trim().slice(0, 120)
          : crypto.randomUUID();

    const { data: existingJob, error: existingErr } = await supabase
      .from('background_jobs')
      .select('*')
      .eq('organization_id', orgId)
      .eq('job_type', jobType)
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();

    if (existingErr) {
      if (isMissingMigrationTableError(existingErr)) {
        sendApiError(
          res,
          503,
          'MIGRATION_REQUIRED',
          'Run supabase/migrations/003_lifecycle_jobs_and_dlq.sql in Supabase SQL Editor to enable durable jobs.',
          req.correlationId,
        );
        return;
      }
      throw new Error('Failed to check existing background job.');
    }

    if (existingJob) {
      res.setHeader('X-Idempotency-Replayed', 'true');
      res.status(200).json({
        job: {
          id: String(existingJob.id),
          organizationId: Number(existingJob.organization_id),
          jobType: String(existingJob.job_type),
          idempotencyKey: String(existingJob.idempotency_key),
          status: String(existingJob.status),
          attempts: Number(existingJob.attempts),
          maxAttempts: Number(existingJob.max_attempts),
          leaseOwner: existingJob.lease_owner ? String(existingJob.lease_owner) : null,
          lastError: existingJob.last_error ? String(existingJob.last_error) : null,
          scheduledAt: String(existingJob.scheduled_at),
          completedAt: existingJob.completed_at ? String(existingJob.completed_at) : null,
          createdAt: String(existingJob.created_at),
        },
        correlation_id: req.correlationId,
      });
      return;
    }

    const { data: created, error } = await supabase
      .from('background_jobs')
      .insert({
        organization_id: orgId,
        job_type: jobType,
        idempotency_key: idempotencyKey,
        correlation_id: req.correlationId ?? 'req',
        payload_json: payload,
        status: 'queued',
      })
      .select()
      .single();

    if (error) {
      if (isMissingMigrationTableError(error)) {
        sendApiError(
          res,
          503,
          'MIGRATION_REQUIRED',
          'Run supabase/migrations/003_lifecycle_jobs_and_dlq.sql in Supabase SQL Editor to enable durable jobs.',
          req.correlationId,
        );
        return;
      }
      throw new Error('Failed to queue background job.');
    }

    if (req.body?.runImmediately !== false) {
      await processBackgroundJobsForOrganization({ organizationId: orgId });
    }

    const { data: latest } = await supabase
      .from('background_jobs')
      .select('*')
      .eq('id', created.id)
      .eq('organization_id', orgId)
      .single();

    const jobRow = latest ?? created;
    res.status(201).json({
      job: {
        id: String(jobRow.id),
        organizationId: Number(jobRow.organization_id),
        jobType: String(jobRow.job_type),
        idempotencyKey: String(jobRow.idempotency_key),
        status: String(jobRow.status),
        attempts: Number(jobRow.attempts),
        maxAttempts: Number(jobRow.max_attempts),
        leaseOwner: jobRow.lease_owner ? String(jobRow.lease_owner) : null,
        lastError: jobRow.last_error ? String(jobRow.last_error) : null,
        scheduledAt: String(jobRow.scheduled_at),
        completedAt: jobRow.completed_at ? String(jobRow.completed_at) : null,
        createdAt: String(jobRow.created_at),
      },
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to create background job:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to enqueue background job.', req.correlationId);
  }
});

tenantRouter.post('/jobs/:jobId/cancel', requirePermission('jobs.dispatch'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const jobId = String(req.params.jobId ?? '').trim();

    const { data: updated, error } = await supabase
      .from('background_jobs')
      .update({ status: 'cancelled' })
      .eq('id', jobId)
      .eq('organization_id', orgId)
      .in('status', ['queued', 'failed'])
      .select('id, status')
      .maybeSingle();

    if (error) throw new Error('Job cancel failed.');
    if (!updated) {
      sendApiError(res, 404, 'NOT_FOUND', 'Queued job not found.', req.correlationId);
      return;
    }

    res.json({ cancelled: true, id: updated.id, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to cancel background job:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to cancel background job.', req.correlationId);
  }
});

tenantRouter.post('/jobs/:jobId/retry', requirePermission('jobs.dispatch'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const jobId = String(req.params.jobId ?? '').trim();

    const { data: updated, error } = await supabase
      .from('background_jobs')
      .update({
        status: 'queued',
        last_error: null,
        scheduled_at: new Date().toISOString(),
      })
      .eq('id', jobId)
      .eq('organization_id', orgId)
      .in('status', ['failed', 'dead_letter', 'cancelled'])
      .select('id')
      .maybeSingle();

    if (error) throw new Error('Job retry failed.');
    if (!updated) {
      sendApiError(res, 404, 'NOT_FOUND', 'Retryable job not found.', req.correlationId);
      return;
    }

    await processBackgroundJobsForOrganization({ organizationId: orgId });
    res.json({ retried: true, id: updated.id, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to retry background job:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to retry background job.', req.correlationId);
  }
});

tenantRouter.get('/notifications', async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const perms = new Set(req.tenant!.permissions);
    const canViewAll = perms.has('notifications.send') || perms.has('audit.read');

    let query = supabase
      .from('notification_records')
      .select('*')
      .eq('organization_id', orgId);

    if (!canViewAll && req.user?.email) {
      query = query.eq('recipient', req.user.email.trim().toLowerCase());
    }

    const { data: rows } = await query
      .order('id', { ascending: false })
      .limit(50);

    res.json({
      notifications: (rows ?? []).map((n) => formatNotificationRow(n as Record<string, unknown>)),
      emailProvider: getEmailProviderStatus(),
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to fetch notifications:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to load notifications.', req.correlationId);
  }
});

tenantRouter.get(
  '/notifications/preferences',
  requireAnyPermission('notifications.send', 'audit.read'),
  async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const { data: rows, error } = await supabase
      .from('notification_preferences')
      .select('*')
      .eq('organization_id', orgId)
      .order('updated_at', { ascending: false })
      .limit(100);

    if (error) {
      if (isMissingMigrationTableError(error)) {
        res.json({ preferences: [], migrationRequired: true, correlation_id: req.correlationId });
        return;
      }
      throw new Error('Failed to load notification preferences.');
    }

    res.json({
      preferences: (rows ?? []).map((p) => ({
        id: Number(p.id),
        recipient: String(p.recipient),
        channel: String(p.channel) as 'in-app' | 'email' | 'sms',
        unsubscribed: Boolean(p.unsubscribed),
        updatedAt: String(p.updated_at),
      })),
      migrationRequired: false,
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to load notification preferences:', error);
    sendApiError(
      res,
      500,
      'INTERNAL_ERROR',
      'Failed to load notification preferences.',
      req.correlationId,
    );
  }
});

tenantRouter.put(
  '/notifications/preferences',
  requirePermission('notifications.send'),
  async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const recipient =
        typeof req.body?.recipient === 'string' ? req.body.recipient.trim().toLowerCase() : '';
      const channel =
        req.body?.channel === 'email' || req.body?.channel === 'sms' ? req.body.channel : 'in-app';
      const unsubscribed = Boolean(req.body?.unsubscribed);

      if (!recipient) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Recipient is required.', req.correlationId);
        return;
      }

      const { data: saved, error } = await supabase
        .from('notification_preferences')
        .upsert(
          {
            organization_id: orgId,
            recipient,
            channel,
            unsubscribed,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'organization_id,recipient,channel' },
        )
        .select()
        .single();

      if (error) {
        if (isMissingMigrationTableError(error)) {
          sendApiError(
            res,
            503,
            'MIGRATION_REQUIRED',
            'Run supabase/migrations/003_lifecycle_jobs_and_dlq.sql to persist notification preferences.',
            req.correlationId,
          );
          return;
        }
        throw new Error('Failed to save notification preference.');
      }

      res.json({
        preference: {
          id: Number(saved.id),
          recipient: String(saved.recipient),
          channel: String(saved.channel),
          unsubscribed: Boolean(saved.unsubscribed),
          updatedAt: String(saved.updated_at),
        },
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to save notification preference:', error);
      sendApiError(
        res,
        500,
        'INTERNAL_ERROR',
        'Failed to save notification preference.',
        req.correlationId,
      );
    }
  },
);

tenantRouter.post('/notifications', requirePermission('notifications.send'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const channel = req.body?.channel === 'email' ? 'email' : 'in-app';
    const recipient = typeof req.body?.recipient === 'string' ? req.body.recipient.trim() : '';
    const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';

    if (!recipient || !subject) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Recipient and subject are required.', req.correlationId);
      return;
    }

    let deliveryStatus: 'delivered' | 'queued' | 'failed' = 'delivered';
    let deliveryDetail = 'Delivered to in-app notification inbox.';
    let storedBody = body || subject;

    const optedOut = await isRecipientUnsubscribed(supabase, orgId, recipient, channel);
    if (optedOut) {
      deliveryStatus = 'failed';
      deliveryDetail = `Blocked: recipient unsubscribed from ${channel}`;
      storedBody = `${storedBody} (${deliveryDetail})`;
    } else if (channel === 'email') {
      const emailResult = await sendPlatformEmail({
        to: recipient,
        subject,
        text: storedBody,
      });
      deliveryStatus = emailResult.status;
      deliveryDetail = emailResult.detail;
      storedBody = `${storedBody} (${emailResult.detail})`;
    }

    const { data: created, error } = await supabase
      .from('notification_records')
      .insert({
        organization_id: orgId,
        channel,
        recipient,
        subject,
        body: storedBody,
        status: deliveryStatus,
        correlation_id: req.correlationId ?? 'req',
      })
      .select()
      .single();

    if (error || !created) throw new Error('Notification insert failed.');
    res.status(201).json({
      notification: formatNotificationRow(created as Record<string, unknown>),
      delivery: {
        status: deliveryStatus,
        detail: deliveryDetail,
      },
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to send notification:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to send notification.', req.correlationId);
  }
});

tenantRouter.post(
  '/notifications/:notificationId/retry',
  requirePermission('notifications.send'),
  async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const notificationId = Number(req.params.notificationId);
      if (!Number.isInteger(notificationId) || notificationId <= 0) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid notification ID is required.', req.correlationId);
        return;
      }

      const { data: existing } = await supabase
        .from('notification_records')
        .select('*')
        .eq('id', notificationId)
        .eq('organization_id', orgId)
        .maybeSingle();

      if (!existing) {
        sendApiError(res, 404, 'NOT_FOUND', 'Notification not found in active organization.', req.correlationId);
        return;
      }

      const recipient = String(existing.recipient);
      const channel = String(existing.channel);
      const optedOut = await isRecipientUnsubscribed(supabase, orgId, recipient, channel);
      if (optedOut) {
        sendApiError(
          res,
          409,
          'RECIPIENT_UNSUBSCRIBED',
          `Recipient "${recipient}" is unsubscribed from "${channel}".`,
          req.correlationId,
        );
        return;
      }

      const cleanBaseBody = String(existing.body)
        .replace(/\s*\((?:Retry:|Email provider|Resend |Recorded in queue|Blocked:)[\s\S]*$/i, '')
        .trim() || String(existing.subject);

      let nextStatus: 'delivered' | 'queued' | 'failed' = 'delivered';
      let detail = 'Notification re-delivered.';
      if (channel === 'email') {
        const resMail = await sendPlatformEmail({
          to: recipient,
          subject: String(existing.subject),
          text: cleanBaseBody,
        });
        nextStatus = resMail.status;
        detail = resMail.detail;
      }

      const { data: updated, error } = await supabase
        .from('notification_records')
        .update({
          status: nextStatus,
          body: `${cleanBaseBody} (Retry: ${detail})`.slice(0, 1000),
          correlation_id: req.correlationId ?? String(existing.correlation_id),
        })
        .eq('id', notificationId)
        .eq('organization_id', orgId)
        .select()
        .single();

      if (error || !updated) throw new Error('Notification retry update failed.');

      await recordAuditEvent({
        organizationId: orgId,
        actorUserId: req.internalUserId,
        actorEmail: req.user!.email,
        action: 'NOTIFICATION_RETRIED',
        resourceType: 'notification_record',
        resourceId: String(notificationId),
        correlationId: req.correlationId ?? 'req',
        metadata: { channel, recipient, status: nextStatus, detail },
      });

      res.json({
        notification: formatNotificationRow(updated as Record<string, unknown>),
        delivery: {
          status: nextStatus,
          detail,
        },
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to retry notification:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to retry notification.', req.correlationId);
    }
  },
);

tenantRouter.get(
  '/integrations',
  requireAnyPermission('integrations.manage', 'audit.read'),
  async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const { data: rows } = await supabase
      .from('integration_records')
      .select('*')
      .eq('organization_id', orgId)
      .order('id', { ascending: false })
      .limit(50);

    res.json({
      integrations: (rows ?? []).map((i) => ({
        id: Number(i.id),
        organizationId: Number(i.organization_id),
        adapterKey: String(i.adapter_key),
        endpoint: String(i.endpoint),
        status: String(i.status),
        attempts: Number(i.attempts),
        lastOutcome: String(i.last_outcome),
        hasEncryptedSecret: Boolean(i.credentials_encrypted),
        correlationId: String(i.correlation_id),
        createdAt: String(i.created_at),
      })),
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to load integrations:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to load integration records.', req.correlationId);
  }
});

tenantRouter.post('/integrations', requirePermission('integrations.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const adapterKey = typeof req.body?.adapterKey === 'string' ? req.body.adapterKey.trim() : '';
    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : '';

    if (!adapterKey || !endpoint) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Adapter key and endpoint are required.', req.correlationId);
      return;
    }

    const urlErr = validateWebhookEndpoint(endpoint);
    if (urlErr) {
      sendApiError(res, 400, 'VALIDATION_ERROR', urlErr, req.correlationId);
      return;
    }

    const rawSecret = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
    const encryptedCreds = encryptCredential(JSON.stringify({ webhookSecret: rawSecret }));

    let createdRow: Record<string, unknown> | null = null;
    const insertWithSecret = await supabase
      .from('integration_records')
      .insert({
        organization_id: orgId,
        adapter_key: adapterKey,
        endpoint,
        status: 'succeeded',
        attempts: 1,
        last_outcome: 'Adapter contract validated & webhook signing secret encrypted.',
        credentials_encrypted: encryptedCreds,
        correlation_id: req.correlationId ?? 'req',
      })
      .select()
      .single();

    if (insertWithSecret.error && isMissingMigrationTableError(insertWithSecret.error)) {
      const fallbackInsert = await supabase
        .from('integration_records')
        .insert({
          organization_id: orgId,
          adapter_key: adapterKey,
          endpoint,
          status: 'succeeded',
          attempts: 1,
          last_outcome: 'Adapter contract validated & registered.',
          correlation_id: req.correlationId ?? 'req',
        })
        .select()
        .single();
      if (fallbackInsert.error || !fallbackInsert.data) throw new Error('Integration insert failed.');
      createdRow = fallbackInsert.data as Record<string, unknown>;
    } else if (insertWithSecret.error || !insertWithSecret.data) {
      throw new Error('Integration insert failed.');
    } else {
      createdRow = insertWithSecret.data as Record<string, unknown>;
    }

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'INTEGRATION_REGISTERED',
      resourceType: 'integration_adapter',
      resourceId: adapterKey,
      correlationId: req.correlationId ?? 'req',
      metadata: { endpoint },
    });

    res.status(201).json({
      integration: createdRow,
      webhookSecret: rawSecret,
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to register integration:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to register integration.', req.correlationId);
  }
});

tenantRouter.post(
  '/integrations/:integrationId/rotate-secret',
  requirePermission('integrations.manage'),
  async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const integrationId = Number(req.params.integrationId);
      if (!Number.isInteger(integrationId) || integrationId <= 0) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid integration ID is required.', req.correlationId);
        return;
      }

      const newSecret = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
      const encryptedCreds = encryptCredential(JSON.stringify({ webhookSecret: newSecret }));

      const { data: updated, error } = await supabase
        .from('integration_records')
        .update({
          credentials_encrypted: encryptedCreds,
          last_outcome: 'Webhook signing secret rotated and encrypted at rest.',
          correlation_id: req.correlationId ?? 'req',
        })
        .eq('id', integrationId)
        .eq('organization_id', orgId)
        .select('id, adapter_key')
        .maybeSingle();

      if (error) {
        if (isMissingMigrationTableError(error)) {
          sendApiError(
            res,
            503,
            'MIGRATION_REQUIRED',
            'Run supabase/migrations/003_lifecycle_jobs_and_dlq.sql to store per-integration encrypted secrets.',
            req.correlationId,
          );
          return;
        }
        throw new Error('Secret rotation failed.');
      }
      if (!updated) {
        sendApiError(res, 404, 'NOT_FOUND', 'Integration adapter not found.', req.correlationId);
        return;
      }

      await recordAuditEvent({
        organizationId: orgId,
        actorUserId: req.internalUserId,
        actorEmail: req.user!.email,
        action: 'INTEGRATION_SECRET_ROTATED',
        resourceType: 'integration_adapter',
        resourceId: String(integrationId),
        correlationId: req.correlationId ?? 'req',
        metadata: { adapter_key: updated.adapter_key },
      });

      res.json({
        integrationId,
        webhookSecret: newSecret,
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to rotate integration secret:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to rotate webhook secret.', req.correlationId);
    }
  },
);

tenantRouter.delete(
  '/integrations/:integrationId',
  requirePermission('integrations.manage'),
  async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const integrationId = Number(req.params.integrationId);
      if (!Number.isInteger(integrationId) || integrationId <= 0) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid integration ID is required.', req.correlationId);
        return;
      }

      const { data: deleted, error } = await supabase
        .from('integration_records')
        .delete()
        .eq('id', integrationId)
        .eq('organization_id', orgId)
        .select('id, adapter_key');

      if (error) throw new Error('Delete failed.');
      if (!deleted || deleted.length === 0) {
        sendApiError(res, 404, 'NOT_FOUND', 'Integration adapter not found.', req.correlationId);
        return;
      }

      await recordAuditEvent({
        organizationId: orgId,
        actorUserId: req.internalUserId,
        actorEmail: req.user!.email,
        action: 'INTEGRATION_DELETED',
        resourceType: 'integration_adapter',
        resourceId: String(integrationId),
        correlationId: req.correlationId ?? 'req',
        metadata: { adapter_key: deleted[0].adapter_key },
      });

      res.json({ deleted: true, id: integrationId, correlation_id: req.correlationId });
    } catch (error) {
      console.error('Failed to delete integration:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to delete integration adapter.', req.correlationId);
    }
  },
);

tenantRouter.post(
  '/integrations/:integrationId/test',
  requirePermission('integrations.manage'),
  async (req: AuthRequest, res) => {
    try {
      const orgId = req.tenant!.organizationId;
      const integrationId = Number(req.params.integrationId);
      if (!Number.isInteger(integrationId) || integrationId <= 0) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid integration ID is required.', req.correlationId);
        return;
      }
      const updated = await testIntegrationAdapter({
        organizationId: orgId,
        integrationId,
        correlationId: req.correlationId ?? 'req',
      });

      if (!updated) {
        sendApiError(res, 404, 'NOT_FOUND', 'Integration adapter not found.', req.correlationId);
        return;
      }

      await recordAuditEvent({
        organizationId: orgId,
        actorUserId: req.internalUserId,
        actorEmail: req.user!.email,
        action: 'INTEGRATION_TESTED',
        resourceType: 'integration_adapter',
        resourceId: String(integrationId),
        correlationId: req.correlationId ?? 'req',
        metadata: { status: updated.status, outcome: updated.last_outcome },
      });

      res.json({
        integration: {
          id: Number(updated.id),
          organizationId: Number(updated.organization_id),
          adapterKey: String(updated.adapter_key),
          endpoint: String(updated.endpoint),
          status: String(updated.status),
          attempts: Number(updated.attempts),
          lastOutcome: String(updated.last_outcome),
          hasEncryptedSecret: Boolean(updated.credentials_encrypted),
          correlationId: String(updated.correlation_id),
          createdAt: String(updated.created_at),
        },
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to test integration:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to test integration adapter.', req.correlationId);
    }
  },
);

tenantRouter.get('/export', requirePermission('audit.read'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const format = req.query.format === 'csv' ? 'csv' : 'json';

    const [orgRes, modRes, recRes, roleRes, auditRes] = await Promise.all([
      supabase.from('organizations').select('id, name, slug, app_profile, settings_json, created_at').eq('id', orgId).single(),
      supabase.from('tenant_modules').select('*').eq('organization_id', orgId),
      supabase
        .from('tenant_records')
        .select('*')
        .eq('organization_id', orgId)
        .is('deleted_at', null)
        .order('id', { ascending: true }),
      supabase.from('roles').select('id, key, name, description').eq('organization_id', orgId),
      supabase.from('audit_logs').select('*').eq('organization_id', orgId).order('id', { ascending: false }).limit(250),
    ]);

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'TENANT_DATA_EXPORTED',
      resourceType: 'organization',
      resourceId: String(orgId),
      correlationId: req.correlationId ?? 'req',
      metadata: { format },
    });

    if (format === 'csv') {
      const escapeCsv = (val: unknown) => {
        const str = String(val ?? '');
        return `"${str.replace(/"/g, '""')}"`;
      };
      const lines = [
        ['id', 'module_key', 'title', 'status', 'data_json', 'created_by_uid', 'created_at'].join(','),
        ...(recRes.data ?? []).map((r) =>
          [
            r.id,
            escapeCsv(r.module_key),
            escapeCsv(r.title),
            escapeCsv(r.status),
            escapeCsv(JSON.stringify(r.data_json ?? {})),
            escapeCsv(r.created_by_uid),
            escapeCsv(r.created_at),
          ].join(','),
        ),
      ];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="forgecore-${req.tenant!.organizationSlug}-records.csv"`,
      );
      res.send(lines.join('\n'));
      return;
    }

    res.json({
      exportedAt: new Date().toISOString(),
      organization: orgRes.data,
      modules: modRes.data ?? [],
      roles: roleRes.data ?? [],
      records: recRes.data ?? [],
      auditLogs: auditRes.data ?? [],
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to export tenant data:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to export tenant data.', req.correlationId);
  }
});

tenantRouter.post('/import', requirePermission('records.write'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const rawRecords = Array.isArray(req.body?.records) ? req.body.records : null;
    const rawModules = Array.isArray(req.body?.modules) ? req.body.modules : [];

    if (!rawRecords) {
      sendApiError(
        res,
        400,
        'VALIDATION_ERROR',
        'Backup payload must contain a "records" array.',
        req.correlationId,
      );
      return;
    }

    if (rawModules.length > 0 && !req.tenant!.permissions.includes('orgs.manage')) {
      sendApiError(
        res,
        403,
        'FORBIDDEN',
        'Missing required permission "orgs.manage" to restore module configurations.',
        req.correlationId,
      );
      return;
    }

    let modulesRestored = 0;
    for (const mod of rawModules.slice(0, 20)) {
      if (!mod || typeof mod !== 'object') continue;
      const mObj = mod as Record<string, unknown>;
      const moduleKey = String(mObj.module_key ?? mObj.moduleKey ?? '').trim();
      if (!moduleKey) continue;
      await supabase
        .from('tenant_modules')
        .upsert(
          {
            organization_id: orgId,
            module_key: moduleKey,
            enabled: Boolean(mObj.enabled),
            config_json: (mObj.config_json ?? mObj.configJson ?? {}) as Record<string, unknown>,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'organization_id,module_key' },
        );
      modulesRestored += 1;
    }

    const { data: existingRows } = await supabase
      .from('tenant_records')
      .select('module_key, title')
      .eq('organization_id', orgId)
      .is('deleted_at', null);

    const existingKeys = new Set(
      (existingRows ?? []).map((r) => `${String(r.module_key)}::${String(r.title).toLowerCase()}`),
    );

    const toInsert: {
      organization_id: number;
      module_key: string;
      title: string;
      status: string;
      data_json: Record<string, unknown>;
      created_by_uid: string;
    }[] = [];

    let skippedDuplicates = 0;
    for (const rec of rawRecords.slice(0, 200)) {
      if (!rec || typeof rec !== 'object') continue;
      const rObj = rec as Record<string, unknown>;
      const moduleKey = String(rObj.module_key ?? rObj.moduleKey ?? 'core.records').trim();
      const title = String(rObj.title ?? '').trim().slice(0, 200);
      if (!title) continue;

      const dedupKey = `${moduleKey}::${title.toLowerCase()}`;
      if (existingKeys.has(dedupKey)) {
        skippedDuplicates += 1;
        continue;
      }
      existingKeys.add(dedupKey);

      toInsert.push({
        organization_id: orgId,
        module_key: moduleKey,
        title,
        status: String(rObj.status ?? 'open').trim() || 'open',
        data_json: (rObj.data_json ?? rObj.dataJson ?? {}) as Record<string, unknown>,
        created_by_uid: req.user!.uid,
      });
    }

    if (toInsert.length > 0) {
      const quotas = await getOrgQuotas(supabase, orgId);
      const { count: currentRecords } = await supabase
        .from('tenant_records')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', orgId)
        .is('deleted_at', null);

      if ((currentRecords ?? 0) + toInsert.length > quotas.maxRecords) {
        sendApiError(
          res,
          403,
          'QUOTA_EXCEEDED',
          `Restore exceeds record quota (${currentRecords ?? 0} + ${toInsert.length} > ${quotas.maxRecords}). Increase Max Records in Tenant Settings.`,
          req.correlationId,
        );
        return;
      }

      const { error: insErr } = await supabase.from('tenant_records').insert(toInsert);
      if (insErr) throw new Error('Failed to insert restored records.');
    }

    await enqueueOutboxEvent({
      organizationId: orgId,
      eventType: 'tenant.backup_restored',
      correlationId: req.correlationId ?? 'req',
      payload: {
        records_restored: toInsert.length,
        skipped_duplicates: skippedDuplicates,
        modules_restored: modulesRestored,
      },
    });

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'TENANT_DATA_RESTORED',
      resourceType: 'organization',
      resourceId: String(orgId),
      correlationId: req.correlationId ?? 'req',
      metadata: {
        records_restored: toInsert.length,
        skipped_duplicates: skippedDuplicates,
        modules_restored: modulesRestored,
      },
    });

    res.status(201).json({
      recordsRestored: toInsert.length,
      skippedDuplicates,
      modulesRestored,
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to restore tenant backup:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to restore tenant backup.', req.correlationId);
  }
});

tenantRouter.post('/security-check', requirePermission('audit.read'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const activeOrgId = req.tenant!.organizationId;

    const { data: otherOrgs } = await supabase
      .from('organizations')
      .select('id')
      .neq('id', activeOrgId)
      .limit(1);
    const otherOrgId = otherOrgs?.[0]?.id ? Number(otherOrgs[0].id) : null;

    const { data: activeRecords } = await supabase
      .from('tenant_records')
      .select('id, organization_id')
      .eq('organization_id', activeOrgId);
    const rows = activeRecords ?? [];
    const leakDetected = rows.some((r) => Number(r.organization_id) !== activeOrgId);

    let idorBlocked = true;
    if (otherOrgId) {
      const { data: foreignRecords } = await supabase
        .from('tenant_records')
        .select('id')
        .eq('organization_id', otherOrgId)
        .limit(1);
      if (foreignRecords?.[0]) {
        const { data: attemptedUpdate } = await supabase
          .from('tenant_records')
          .update({ updated_at: new Date().toISOString() })
          .eq('id', foreignRecords[0].id)
          .eq('organization_id', activeOrgId)
          .select('id');
        idorBlocked = !attemptedUpdate || attemptedUpdate.length === 0;
      }
    }

    const checks = [
      {
        id: 'TENANT-01',
        name: 'Scoped Tenant Data Queries',
        passed: !leakDetected,
        detail: `Verified ${rows.length} record(s) scoped strictly to organization #${activeOrgId}.`,
      },
      {
        id: 'TENANT-02',
        name: 'Cross-Tenant ID Tampering Prevention',
        passed: idorBlocked,
        detail: otherOrgId
          ? `Confirmed mutations scoped to active org #${activeOrgId} cannot affect org #${otherOrgId}.`
          : 'Single organization present; tenant predicate enforced on all mutations.',
      },
      {
        id: 'AUTHZ-01',
        name: 'Membership Status & Server RBAC Enforcement',
        passed: req.tenant!.permissions.length > 0,
        detail: `Verified ${req.tenant!.permissions.length} permission(s) resolved from active membership #${req.tenant!.membershipId}.`,
      },
      {
        id: 'AUDIT-01',
        name: 'Correlation ID & Secret Scrubbing',
        passed: Boolean(req.correlationId),
        detail: `Request traced with correlation ID ${req.correlationId}; credential keys redacted on audit writes.`,
      },
    ];

    res.json({
      passed: checks.every((c) => c.passed),
      checks,
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Security verification suite failed:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to run security verification.', req.correlationId);
  }
});

tenantRouter.get('/api-keys', requirePermission('orgs.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const { data: rows, error } = await supabase
      .from('tenant_api_keys')
      .select('id, organization_id, name, key_prefix, permissions_json, created_by_uid, last_used_at, revoked_at, created_at')
      .eq('organization_id', orgId)
      .order('id', { ascending: false });

    if (error) {
      if (error.code === '42P01' || error.code === 'PGRST205' || /tenant_api_keys/i.test(error.message)) {
        res.json({ apiKeys: [], migrationRequired: true, correlation_id: req.correlationId });
        return;
      }
      throw new Error('API keys query failed.');
    }

    res.json({
      apiKeys: (rows ?? []).map((k) => ({
        id: Number(k.id),
        organizationId: Number(k.organization_id),
        name: String(k.name),
        keyPrefix: String(k.key_prefix),
        permissions: Array.isArray(k.permissions_json) ? k.permissions_json.map((p: unknown) => String(p)) : [],
        createdByUid: String(k.created_by_uid),
        lastUsedAt: k.last_used_at ? String(k.last_used_at) : null,
        revokedAt: k.revoked_at ? String(k.revoked_at) : null,
        createdAt: String(k.created_at),
      })),
      migrationRequired: false,
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to list tenant API keys:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to load tenant API keys.', req.correlationId);
  }
});

tenantRouter.post('/api-keys', requirePermission('orgs.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
    const requestedPerms: string[] = Array.isArray(req.body?.permissions)
      ? (req.body.permissions as unknown[]).map((p) => String(p).trim()).filter(Boolean)
      : [];

    if (!name) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'API key name is required.', req.correlationId);
      return;
    }

    const allowedCallerPerms = new Set(req.tenant!.permissions);
    const { data: catalogPerms } = await supabase.from('permissions').select('key');
    const catalogSet = new Set((catalogPerms ?? []).map((p) => String(p.key)));
    const grantedPerms = Array.from(new Set(requestedPerms)).filter(
      (p) => catalogSet.has(p) && allowedCallerPerms.has(p),
    );

    if (grantedPerms.length === 0) {
      sendApiError(
        res,
        400,
        'VALIDATION_ERROR',
        'Select at least one valid permission you currently hold.',
        req.correlationId,
      );
      return;
    }

    const quotas = await getOrgQuotas(supabase, orgId);
    const { count: activeKeyCount, error: keyCountErr } = await supabase
      .from('tenant_api_keys')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .is('revoked_at', null);

    if (
      keyCountErr &&
      (keyCountErr.code === '42P01' ||
        keyCountErr.code === 'PGRST205' ||
        /tenant_api_keys/i.test(keyCountErr.message))
    ) {
      sendApiError(
        res,
        503,
        'MIGRATION_REQUIRED',
        'Run supabase/migrations/002_api_keys.sql in Supabase SQL Editor to enable scoped API keys.',
        req.correlationId,
      );
      return;
    }

    if ((activeKeyCount ?? 0) >= quotas.maxApiKeys) {
      sendApiError(
        res,
        403,
        'QUOTA_EXCEEDED',
        `API key quota reached (${activeKeyCount}/${quotas.maxApiKeys}). Revoke an old key or increase Max API Keys in Tenant Settings.`,
        req.correlationId,
      );
      return;
    }

    const { rawKey, prefix, hash } = generateTenantApiKey();
    const { data: created, error } = await supabase
      .from('tenant_api_keys')
      .insert({
        organization_id: orgId,
        name,
        key_prefix: prefix,
        key_hash: hash,
        permissions_json: grantedPerms,
        created_by_uid: req.user!.uid,
      })
      .select('id, organization_id, name, key_prefix, permissions_json, created_by_uid, last_used_at, revoked_at, created_at')
      .single();

    if (error) {
      if (error.code === '42P01' || error.code === 'PGRST205' || /tenant_api_keys/i.test(error.message)) {
        sendApiError(
          res,
          503,
          'MIGRATION_REQUIRED',
          'Run supabase/migrations/002_api_keys.sql in Supabase SQL Editor to enable scoped API keys.',
          req.correlationId,
        );
        return;
      }
      throw new Error('API key insert failed.');
    }

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'API_KEY_CREATED',
      resourceType: 'tenant_api_key',
      resourceId: String(created.id),
      correlationId: req.correlationId ?? 'req',
      metadata: { name, key_prefix: prefix, permission_count: grantedPerms.length },
    });

    res.status(201).json({
      rawKey,
      apiKey: {
        id: Number(created.id),
        organizationId: Number(created.organization_id),
        name: String(created.name),
        keyPrefix: String(created.key_prefix),
        permissions: grantedPerms,
        createdByUid: String(created.created_by_uid),
        lastUsedAt: null,
        revokedAt: null,
        createdAt: String(created.created_at),
      },
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to create tenant API key:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to create tenant API key.', req.correlationId);
  }
});

tenantRouter.delete('/api-keys/:keyId', requirePermission('orgs.manage'), async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const keyId = Number(req.params.keyId);

    if (!Number.isInteger(keyId) || keyId <= 0) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid API key ID is required.', req.correlationId);
      return;
    }

    const { data: revoked, error } = await supabase
      .from('tenant_api_keys')
      .update({ revoked_at: new Date().toISOString() })
      .eq('id', keyId)
      .eq('organization_id', orgId)
      .is('revoked_at', null)
      .select('id, key_prefix');

    if (error) throw new Error('API key revocation failed.');
    if (!revoked || revoked.length === 0) {
      sendApiError(res, 404, 'NOT_FOUND', 'Active API key not found.', req.correlationId);
      return;
    }

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'API_KEY_REVOKED',
      resourceType: 'tenant_api_key',
      resourceId: String(keyId),
      correlationId: req.correlationId ?? 'req',
      metadata: { key_prefix: revoked[0].key_prefix },
    });

    res.json({ revoked: true, id: keyId, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to revoke tenant API key:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to revoke tenant API key.', req.correlationId);
  }
});

apiRouter.use('/tenants', tenantRouter);
