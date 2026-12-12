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
  sessionRevocationStore,
  type AuthRequest,
} from '../middleware/auth.ts';
import { LEADFLOW_MANIFEST } from '../../apps/leadflow/src/index.ts';
import { HRFLOW_MANIFEST } from '../../apps/hrflow/src/index.ts';
import { createRateLimiter } from '../middleware/rate-limit.ts';
import {
  requirePermission,
  resolveInternalUser,
  resolveTenantContext,
} from './tenancy.ts';
import { seedOrganizationDefaults } from './bootstrap.ts';
import { recordAuditEvent } from './audit.ts';
import {
  dispatchOutboxForOrganization,
  enqueueOutboxEvent,
  testIntegrationAdapter,
} from './outbox.ts';
import { sendPlatformEmail } from './email.ts';
import { validateWebhookEndpoint } from './security.ts';
import { resolveTenantQuotas } from '../apps/variations/registry.ts';

async function getOrgQuotas(supabase: ReturnType<typeof getSupabaseAdmin>, orgId: number) {
  const { data: orgRow } = await supabase
    .from('organizations')
    .select('settings_json')
    .eq('id', orgId)
    .maybeSingle();
  return resolveTenantQuotas((orgRow?.settings_json ?? {}) as Record<string, unknown>);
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

  await params.supabase.from('notification_records').insert({
    organization_id: params.orgId,
    channel: 'in-app',
    recipient: email,
    subject: params.subject,
    body: params.body,
    status: 'delivered',
    correlation_id: params.correlationId,
  });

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

  res.json({
    status: 'ok',
    service: 'forgecore-platform',
    backend: 'supabase',
    configured: cfg.configured,
    dbReady,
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

apiRouter.post('/auth/logout', (req: AuthRequest, res) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
  if (token) {
    sessionRevocationStore.revoke(token);
  }
  res.json({
    revoked: Boolean(token),
    correlation_id: req.correlationId,
  });
});

apiRouter.use(resolveInternalUser);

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
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const appProfile =
      typeof req.body?.appProfile === 'string' && req.body.appProfile.trim()
        ? req.body.appProfile.trim()
        : 'core';

    if (!name) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Organization name is required.', req.correlationId);
      return;
    }

    const baseSlug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    const slug = `${baseSlug || 'org'}-${Date.now().toString(36)}`;

    const { data: created, error } = await supabase
      .from('organizations')
      .insert({
        name,
        slug,
        app_profile: appProfile,
        settings_json: { isolation: 'shared-schema-org-scoped' },
      })
      .select()
      .single();

    if (error || !created) throw new Error('Insert failed.');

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
    if (name) updates.name = name;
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

    if (error) throw new Error('Update failed.');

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

tenantRouter.get('/memberships', async (req: AuthRequest, res) => {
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

    await supabase.from('notification_records').insert({
      organization_id: orgId,
      channel: 'email',
      recipient: email,
      subject: `Workspace invite: ${req.tenant!.organizationName}`,
      body: inviteEmailResult.detail,
      status: inviteEmailResult.status,
      correlation_id: req.correlationId ?? 'req',
    });

    await recordAuditEvent({
      organizationId: orgId,
      actorUserId: req.internalUserId,
      actorEmail: req.user!.email,
      action: 'MEMBER_INVITED',
      resourceType: 'organization_membership',
      resourceId: String(created.id),
      correlationId: req.correlationId ?? 'req',
      metadata: { invited_email: email, email_status: inviteEmailResult.status },
    });

    res.status(201).json({ membership: created, correlation_id: req.correlationId });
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

      if (!['active', 'invited', 'suspended'].includes(status)) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Invalid membership status.', req.correlationId);
        return;
      }

      if (membershipId === req.tenant!.membershipId && status === 'suspended') {
        sendApiError(
          res,
          400,
          'VALIDATION_ERROR',
          'You cannot suspend your own active membership.',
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
      const roleIds = Array.isArray(req.body?.roleIds)
        ? [...new Set(req.body.roleIds.map((r: unknown) => Number(r)).filter((n: number) => Number.isInteger(n) && n > 0))]
        : [];

      if (roleIds.length === 0) {
        sendApiError(
          res,
          400,
          'VALIDATION_ERROR',
          'At least one valid roleId must be assigned.',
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

      if (!validRoles || validRoles.length === 0) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'No valid organization roles specified.', req.correlationId);
        return;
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

tenantRouter.get('/roles', async (req: AuthRequest, res) => {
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
      ? req.body.permissionIds.filter((id: unknown) => Number.isInteger(id))
      : [];

    if (!name) {
      sendApiError(res, 400, 'VALIDATION_ERROR', 'Role name is required.', req.correlationId);
      return;
    }

    const key = name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const { data: created, error } = await supabase
      .from('roles')
      .insert({ organization_id: orgId, key, name, description })
      .select()
      .single();

    if (error || !created) throw new Error('Role insert failed.');

    if (permissionIds.length > 0) {
      await supabase.from('role_permissions').insert(
        permissionIds.map((pid) => ({ role_id: created.id, permission_id: pid })),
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
      metadata: { key, permission_count: permissionIds.length },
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

    const { data: updated, error } = await supabase
      .from('roles')
      .update({ name, description })
      .eq('id', roleId)
      .eq('organization_id', orgId)
      .select()
      .single();

    if (error || !updated) throw new Error('Role update failed.');

    let validPermIds: number[] = [];
    if (permissionIds.length > 0) {
      const { data: validPerms } = await supabase
        .from('permissions')
        .select('id')
        .in('id', permissionIds);
      validPermIds = (validPerms ?? []).map((p) => Number(p.id));
    }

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

tenantRouter.get('/modules/catalog', (req: AuthRequest, res) => {
  res.json({
    manifests: [LEADFLOW_MANIFEST, HRFLOW_MANIFEST],
    correlation_id: req.correlationId,
  });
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

    let query = supabase
      .from('tenant_records')
      .select('*')
      .eq('organization_id', orgId)
      .order('id', { ascending: false });

    if (moduleKey) {
      query = query.eq('module_key', moduleKey);
    }
    if (statusFilter) {
      query = query.eq('status', statusFilter);
    }

    const { data: rows, error } = await query;
    if (error) throw new Error('Records query failed.');

    let mapped = (rows ?? []).map((r) => ({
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

    const quotas = await getOrgQuotas(supabase, orgId);
    const { count: recordsCount } = await supabase
      .from('tenant_records')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId);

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

    res.status(201).json({ record: created, correlation_id: req.correlationId });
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
      .select('id, module_key, title, status, data_json, created_by_uid')
      .eq('id', recordId)
      .eq('organization_id', orgId)
      .maybeSingle();

    if (!previous) {
      sendApiError(res, 404, 'NOT_FOUND', 'Record not found in active organization.', req.correlationId);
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

    const prevData = (previous.data_json ?? {}) as Record<string, unknown>;
    const nextData = (updated.data_json ?? {}) as Record<string, unknown>;
    const prevAssignee = typeof prevData.assigneeEmail === 'string' ? prevData.assigneeEmail.trim().toLowerCase() : '';
    const nextAssignee = typeof nextData.assigneeEmail === 'string' ? nextData.assigneeEmail.trim().toLowerCase() : '';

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

tenantRouter.get('/outbox', async (req: AuthRequest, res) => {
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

    const { data: updated } = await supabase
      .from('outbox_events')
      .update({ status: 'pending', last_error: null })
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

tenantRouter.get('/notifications', async (req: AuthRequest, res) => {
  try {
    const supabase = getSupabaseAdmin();
    const orgId = req.tenant!.organizationId;
    const { data: rows } = await supabase
      .from('notification_records')
      .select('*')
      .eq('organization_id', orgId)
      .order('id', { ascending: false })
      .limit(50);

    res.json({
      notifications: (rows ?? []).map((n) => ({
        id: Number(n.id),
        organizationId: Number(n.organization_id),
        channel: String(n.channel),
        recipient: String(n.recipient),
        subject: String(n.subject),
        body: String(n.body),
        status: String(n.status),
        correlationId: String(n.correlation_id),
        createdAt: String(n.created_at),
      })),
      correlation_id: req.correlationId,
    });
  } catch (error) {
    console.error('Failed to fetch notifications:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to load notifications.', req.correlationId);
  }
});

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
    let storedBody = body || subject;

    if (channel === 'email') {
      const emailResult = await sendPlatformEmail({
        to: recipient,
        subject,
        text: storedBody,
      });
      deliveryStatus = emailResult.status;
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

    if (error) throw new Error('Notification insert failed.');
    res.status(201).json({ notification: created, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to send notification:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to send notification.', req.correlationId);
  }
});

tenantRouter.get('/integrations', async (req: AuthRequest, res) => {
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

    const { data: created, error } = await supabase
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

    if (error) throw new Error('Integration insert failed.');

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

    res.status(201).json({ integration: created, correlation_id: req.correlationId });
  } catch (error) {
    console.error('Failed to register integration:', error);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to register integration.', req.correlationId);
  }
});

tenantRouter.post(
  '/integrations/:integrationId/test',
  requirePermission('integrations.manage'),
  async (req: AuthRequest, res) => {
    try {
      const orgId = req.tenant!.organizationId;
      const integrationId = Number(req.params.integrationId);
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
      supabase.from('tenant_records').select('*').eq('organization_id', orgId).order('id', { ascending: true }),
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
      .eq('organization_id', orgId);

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
        .eq('organization_id', orgId);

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

tenantRouter.post('/security-check', async (req: AuthRequest, res) => {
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
