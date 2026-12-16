import type { NextFunction, Response } from 'express';
import { getSupabaseAdmin } from '../lib/supabase-admin.ts';
import { sendApiError, type AuthRequest } from '../middleware/auth.ts';
import { ensureStarterWorkspacesForUser, getOrCreateUser } from './bootstrap.ts';

export async function resolveInternalUser(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (!req.user) {
    sendApiError(res, 401, 'UNAUTHORIZED', 'Authentication required.', req.correlationId);
    return;
  }

  if (req.apiKeyAuth) {
    next();
    return;
  }

  try {
    const email = req.user.email;
    const displayName = req.user.name ?? email.split('@')[0];
    const userRow = await getOrCreateUser(req.user.uid, email, displayName, Boolean(req.user.emailVerified));
    req.internalUserId = userRow.id;

    await ensureStarterWorkspacesForUser({
      userId: userRow.id,
      uid: userRow.uid,
      email: userRow.email,
      correlationId: req.correlationId ?? 'bootstrap',
    });

    next();
  } catch (error) {
    const statusCode =
      typeof (error as { statusCode?: unknown })?.statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500;
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Failed to synchronize user context.';
    if (statusCode === 503) {
      console.warn('Upstream Supabase Data API unavailable during user sync:', message);
      sendApiError(res, 503, 'SUPABASE_UNAVAILABLE', message, req.correlationId);
      return;
    }
    console.error('Failed to resolve internal user:', message);
    sendApiError(res, 500, 'INTERNAL_ERROR', message, req.correlationId);
  }
}

export async function resolveTenantContext(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (!req.internalUserId && !req.apiKeyAuth) {
    sendApiError(res, 401, 'UNAUTHORIZED', 'Authenticated user context missing.', req.correlationId);
    return;
  }

  const rawOrgHeader = req.headers['x-organization-id'];
  const orgId = Number(Array.isArray(rawOrgHeader) ? rawOrgHeader[0] : rawOrgHeader);
  if (!Number.isInteger(orgId) || orgId <= 0) {
    sendApiError(
      res,
      400,
      'MISSING_ORGANIZATION_CONTEXT',
      'Valid X-Organization-Id header is required for tenant-scoped requests.',
      req.correlationId,
    );
    return;
  }

  try {
    const supabase = getSupabaseAdmin();
    const { data: orgRow } = await supabase
      .from('organizations')
      .select('*')
      .eq('id', orgId)
      .maybeSingle();

    if (!orgRow) {
      sendApiError(res, 404, 'ORGANIZATION_NOT_FOUND', 'Organization does not exist.', req.correlationId);
      return;
    }

    if (req.apiKeyAuth) {
      if (req.apiKeyAuth.organizationId !== orgId) {
        sendApiError(
          res,
          403,
          'TENANT_ACCESS_DENIED',
          'API key is not authorized for the requested organization.',
          req.correlationId,
        );
        return;
      }

      req.tenant = {
        organizationId: Number(orgRow.id),
        organizationSlug: String(orgRow.slug),
        organizationName: String(orgRow.name),
        userId: 0,
        membershipId: 0,
        roleKeys: ['api_key'],
        permissions: req.apiKeyAuth.permissions,
      };
      next();
      return;
    }

    const { data: membership } = await supabase
      .from('organization_memberships')
      .select('*')
      .eq('organization_id', orgId)
      .eq('user_id', req.internalUserId!)
      .maybeSingle();

    if (!membership) {
      sendApiError(
        res,
        403,
        'TENANT_ACCESS_DENIED',
        'You are not a member of the requested organization.',
        req.correlationId,
      );
      return;
    }

    if (membership.status !== 'active') {
      sendApiError(
        res,
        403,
        'MEMBERSHIP_INACTIVE',
        `Membership status is "${membership.status}". Active membership is required.`,
        req.correlationId,
      );
      return;
    }

    const { data: assignedRoleLinks } = await supabase
      .from('membership_roles')
      .select('role_id')
      .eq('membership_id', membership.id);

    const roleIds = (assignedRoleLinks ?? []).map((r) => Number(r.role_id));
    let roleKeys: string[] = [];
    let permissionKeys: string[] = [];

    if (roleIds.length > 0) {
      const { data: roleRows } = await supabase
        .from('roles')
        .select('id, key')
        .in('id', roleIds);
      roleKeys = (roleRows ?? []).map((r) => String(r.key));

      const { data: rpRows } = await supabase
        .from('role_permissions')
        .select('permission_id')
        .in('role_id', roleIds);
      const permIds = [...new Set((rpRows ?? []).map((rp) => Number(rp.permission_id)))];
      if (permIds.length > 0) {
        const { data: permRows } = await supabase
          .from('permissions')
          .select('key')
          .in('id', permIds);
        permissionKeys = (permRows ?? []).map((p) => String(p.key));
      }
    }

    req.tenant = {
      organizationId: Number(orgRow.id),
      organizationSlug: String(orgRow.slug),
      organizationName: String(orgRow.name),
      userId: req.internalUserId!,
      membershipId: Number(membership.id),
      roleKeys,
      permissions: permissionKeys,
    };

    next();
  } catch (error) {
    console.error('Tenant context resolution error:', error);
    sendApiError(res, 500, 'TENANT_CONTEXT_ERROR', 'Unable to validate organization membership.', req.correlationId);
  }
}

export function requirePermission(permissionKey: string) {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.tenant) {
      sendApiError(res, 403, 'FORBIDDEN', 'Tenant context is not resolved.', req.correlationId);
      return;
    }
    if (!req.tenant.permissions.includes(permissionKey)) {
      sendApiError(
        res,
        403,
        'FORBIDDEN',
        `Missing required permission "${permissionKey}".`,
        req.correlationId,
      );
      return;
    }
    next();
  };
}

export function requireAnyPermission(...permissionKeys: string[]) {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.tenant) {
      sendApiError(res, 403, 'FORBIDDEN', 'Tenant context is not resolved.', req.correlationId);
      return;
    }
    const allowed = permissionKeys.some((key) => req.tenant!.permissions.includes(key));
    if (!allowed) {
      sendApiError(
        res,
        403,
        'FORBIDDEN',
        `Missing one of required permissions: ${permissionKeys.join(', ')}.`,
        req.correlationId,
      );
      return;
    }
    next();
  };
}
