import crypto from 'node:crypto';
import { LEADFLOW_PERMISSIONS } from '../../apps/leadflow/src/index.ts';
import { HRFLOW_PERMISSIONS } from '../../apps/hrflow/src/index.ts';
import { ARTCRAFT_PERMISSIONS } from '../../apps/artcraft/src/index.ts';
import { getServiceKeyRoleWarning, getSupabaseAdmin } from '../lib/supabase-admin.ts';

export const CORE_PERMISSIONS = [
  { key: 'orgs.manage', scope: 'core', description: 'Update organization settings and module toggles' },
  { key: 'members.manage', scope: 'core', description: 'Invite, suspend, and assign roles to members' },
  { key: 'roles.manage', scope: 'core', description: 'Create custom roles and map permissions' },
  { key: 'audit.read', scope: 'core', description: 'Inspect organization audit trail' },
  { key: 'jobs.dispatch', scope: 'core', description: 'Dispatch and retry outbox/background jobs' },
  { key: 'records.read', scope: 'core', description: 'Read tenant-scoped module records' },
  { key: 'records.write', scope: 'core', description: 'Create, update, and delete tenant records' },
  { key: 'integrations.manage', scope: 'core', description: 'Configure and run external integration adapters' },
  { key: 'notifications.send', scope: 'core', description: 'Dispatch notifications via configured channels' },
  ...LEADFLOW_PERMISSIONS.map((p) => ({ key: p.key, scope: p.scope, description: p.description })),
  ...HRFLOW_PERMISSIONS.map((p) => ({ key: p.key, scope: p.scope, description: p.description })),
  ...ARTCRAFT_PERMISSIONS.map((p) => ({ key: p.key, scope: p.scope, description: p.description })),
];

export const DEFAULT_VARIATION_MODULES = [
  { moduleKey: 'core.records', enabled: true, configJson: { label: 'Core Records' } },
  { moduleKey: 'variation.leadflow', enabled: false, configJson: { label: 'LeadFlow Variation' } },
  { moduleKey: 'variation.hrflow', enabled: false, configJson: { label: 'HRFlow Variation' } },
  {
    moduleKey: 'variation.artcraft',
    enabled: false,
    configJson: { label: 'ArtCraft Creative Studio' },
  },
];

export async function ensurePermissionCatalog(): Promise<void> {
  const supabase = getSupabaseAdmin();
  const { data: existingRows, error: selectErr } = await supabase
    .from('permissions')
    .select('key')
    .is('organization_id', null);

  if (selectErr) {
    console.error('Permission catalog lookup failed:', selectErr.code, selectErr.message);
    throw new Error('Failed to initialize permission catalog.');
  }

  const existingKeys = new Set((existingRows ?? []).map((r) => String(r.key)));
  const missing = CORE_PERMISSIONS.filter((p) => !existingKeys.has(p.key)).map((p) => ({
    ...p,
    organization_id: null,
  }));

  if (missing.length > 0) {
    const { error } = await supabase.from('permissions').insert(missing);
    if (error && error.code !== '23505') {
      console.error('Permission catalog seed failed:', error.code, error.message);
      throw new Error('Failed to initialize permission catalog.');
    }
  }
}

export async function getOrCreateUser(
  uid: string,
  email: string,
  displayName: string,
  emailVerified = false,
) {
  if (!emailVerified) {
    const err = new Error('Email verification is required before activating user account.') as Error & {
      statusCode?: number;
    };
    err.statusCode = 403;
    throw err;
  }
  const keyWarning = getServiceKeyRoleWarning();
  if (keyWarning) {
    console.error('Supabase key configuration issue:', keyWarning);
    throw new Error(keyWarning);
  }

  const supabase = getSupabaseAdmin();
  const normalizedEmail = email.trim().toLowerCase();
  let lastError: { code?: string; message?: string; details?: string; hint?: string } | null = null;
  let lastStatus = 0;

  // 1. Check if user already exists by uid or pending invitation email
  const { data: existingByUid, error: uidErr, status: uidStatus } = await supabase
    .from('users')
    .select('*')
    .eq('uid', uid)
    .maybeSingle();

  if (uidErr) {
    lastError = uidErr;
    lastStatus = uidStatus;
  } else if (existingByUid) {
    const needsSync =
      String(existingByUid.email) !== normalizedEmail ||
      (displayName.trim() && String(existingByUid.display_name) !== displayName.trim());
    if (needsSync) {
      await supabase
        .from('users')
        .update({
          email: normalizedEmail,
          display_name: displayName.trim() || String(existingByUid.display_name),
        })
        .eq('id', existingByUid.id);
    }

    if (emailVerified) {
      // Activate any pending invitations matching this verified user
      await supabase
        .from('organization_memberships')
        .update({ status: 'active' })
        .eq('user_id', existingByUid.id)
        .eq('status', 'invited');
    }

    return {
      id: Number(existingByUid.id),
      uid: String(existingByUid.uid),
      email: normalizedEmail,
      displayName: displayName.trim() || String(existingByUid.display_name),
      createdAt: String(existingByUid.created_at),
    };
  }

  if (!uidErr && emailVerified) {
    const { data: invitedRow } = await supabase
      .from('users')
      .select('*')
      .eq('email', normalizedEmail)
      .like('uid', 'invited-%')
      .maybeSingle();

    if (invitedRow && String(invitedRow.email).trim().toLowerCase() === normalizedEmail) {
      const { data: claimed, error: claimErr } = await supabase
        .from('users')
        .update({
          uid,
          display_name: displayName.trim() || String(invitedRow.display_name),
        })
        .eq('id', invitedRow.id)
        .select()
        .single();

      if (!claimErr && claimed) {
        await supabase
          .from('organization_memberships')
          .update({ status: 'active' })
          .eq('user_id', claimed.id)
          .eq('status', 'invited');

        return {
          id: Number(claimed.id),
          uid: String(claimed.uid),
          email: String(claimed.email),
          displayName: String(claimed.display_name),
          createdAt: String(claimed.created_at),
        };
      }
    }
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, error, status } = await supabase
      .from('users')
      .upsert(
        { uid, email: normalizedEmail, display_name: displayName },
        { onConflict: 'uid' },
      )
      .select()
      .single();

    if (!error && data) {
      return {
        id: Number(data.id),
        uid: String(data.uid),
        email: String(data.email),
        displayName: String(data.display_name),
        createdAt: String(data.created_at),
      };
    }

    lastError = error;
    lastStatus = status;

    const isTransient = error?.code === 'PGRST002' || status === 503;
    if (!isTransient || attempt === 2) break;
    await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
  }

  const code = lastError?.code ?? (lastStatus ? `HTTP_${lastStatus}` : 'UNKNOWN');
  const msg = lastError?.message ?? 'No user row returned';

  if (code === 'PGRST002' || lastStatus === 503) {
    console.warn(`Supabase Data API unavailable [${code}]: ${msg}`);
    const err = new Error(
      'Supabase Data API is returning 503 (PGRST002: schema cache unavailable). In your Supabase Dashboard, make sure the project is active, run "NOTIFY pgrst, \'reload schema\';" in SQL Editor or restart the project/API under Project Settings, then click Retry.',
    ) as Error & { statusCode?: number };
    err.statusCode = 503;
    throw err;
  }

  console.error(
    `Database user upsert failed [${code}]: ${msg}`,
    lastError?.details ?? '',
    lastError?.hint ?? '',
  );

  if (code === '42P01' || code === 'PGRST205') {
    throw new Error(
      'Database tables not found. Run supabase/migrations/001_forgecore_schema.sql in your Supabase SQL Editor.',
    );
  }
  if (code === '42501') {
    throw new Error(
      'Permission denied writing to public.users. Ensure SUPABASE_SERVICE_ROLE_KEY is the service_role secret key, not the anon key.',
    );
  }
  throw new Error(`Database user sync failed (${code}): ${msg}`);
}

export async function createOrganizationTransaction(params: {
  name: string;
  slug: string;
  appProfile: string;
  settingsJson: Record<string, unknown>;
  ownerUserId: number;
  ownerEmail: string;
  ownerUid: string;
  correlationId: string;
}): Promise<{
  organization: { id: number; name: string; slug: string; appProfile: string };
  membershipId: number;
}> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.rpc('tx_create_organization_with_defaults', {
    p_name: params.name,
    p_slug: params.slug,
    p_app_profile: params.appProfile,
    p_settings_json: params.settingsJson,
    p_owner_user_id: params.ownerUserId,
    p_owner_email: params.ownerEmail,
    p_owner_uid: params.ownerUid,
    p_correlation_id: params.correlationId,
    p_event_id: crypto.randomUUID(),
    p_permissions: CORE_PERMISSIONS,
  });

  if (error) {
    const err = new Error(error.message || 'Organization transaction failed.') as Error & { code?: string };
    err.code = error.code;
    throw err;
  }

  const payload = (data ?? {}) as { organization?: Record<string, unknown>; membership_id?: number };
  const orgRow = payload.organization;
  if (!orgRow || !orgRow.id) {
    throw new Error('Organization transaction returned no organization row.');
  }

  return {
    organization: {
      id: Number(orgRow.id),
      name: String(orgRow.name),
      slug: String(orgRow.slug),
      appProfile: String(orgRow.app_profile),
    },
    membershipId: Number(payload.membership_id ?? 0),
  };
}

export async function ensureStarterWorkspacesForUser(params: {
  userId: number;
  uid: string;
  email: string;
  correlationId: string;
}): Promise<void> {
  const supabase = getSupabaseAdmin();
  const { data: existing } = await supabase
    .from('organization_memberships')
    .select('id')
    .eq('user_id', params.userId)
    .limit(1);

  if (existing && existing.length > 0) return;

  const shortUid = params.uid.slice(0, 6).toLowerCase();

  await createOrganizationTransaction({
    name: 'ForgeCore Base Workspace',
    slug: `core-${shortUid}-${Date.now()}`,
    appProfile: 'core',
    settingsJson: { environment: 'foundation', isolation: 'strict' },
    ownerUserId: params.userId,
    ownerEmail: params.email,
    ownerUid: params.uid,
    correlationId: params.correlationId,
  });

  await createOrganizationTransaction({
    name: 'LeadFlow Sandbox Tenant',
    slug: `leadflow-${shortUid}-${Date.now() + 1}`,
    appProfile: 'leadflow',
    settingsJson: { environment: 'variation-demo', domain: 'HVAC & Plumbing Leads' },
    ownerUserId: params.userId,
    ownerEmail: params.email,
    ownerUid: params.uid,
    correlationId: params.correlationId,
  });
}
