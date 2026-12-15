import crypto from 'node:crypto';
import { getServiceKeyRoleWarning, getSupabaseAdmin } from '../lib/supabase-admin.ts';
import { recordAuditEvent } from './audit.ts';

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
  { key: 'leads.create', scope: 'leadflow', description: 'Create new prospect leads' },
  { key: 'leads.assign', scope: 'leadflow', description: 'Assign leads to sales representatives' },
  { key: 'employees.read', scope: 'hrflow', description: 'View employee directory records' },
  { key: 'leave.approve', scope: 'hrflow', description: 'Approve or reject employee leave requests' },
];

export const DEFAULT_VARIATION_MODULES = [
  { moduleKey: 'core.records', enabled: true, configJson: { label: 'Core Records' } },
  { moduleKey: 'variation.leadflow', enabled: false, configJson: { label: 'LeadFlow Variation' } },
  { moduleKey: 'variation.hrflow', enabled: false, configJson: { label: 'HRFlow Variation' } },
];

export async function ensurePermissionCatalog(): Promise<void> {
  const supabase = getSupabaseAdmin();
  const { error } = await supabase
    .from('permissions')
    .upsert(CORE_PERMISSIONS, { onConflict: 'key', ignoreDuplicates: true });

  if (error) {
    console.error('Permission catalog seed failed:', error.code, error.message);
    throw new Error('Failed to initialize permission catalog.');
  }
}

export async function getOrCreateUser(uid: string, email: string, displayName: string) {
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

    // Activate any pending invitations matching this user
    await supabase
      .from('organization_memberships')
      .update({ status: 'active' })
      .eq('user_id', existingByUid.id)
      .eq('status', 'invited');

    return {
      id: Number(existingByUid.id),
      uid: String(existingByUid.uid),
      email: normalizedEmail,
      displayName: displayName.trim() || String(existingByUid.display_name),
      createdAt: String(existingByUid.created_at),
    };
  }

  if (!uidErr) {
    const { data: invitedRow } = await supabase
      .from('users')
      .select('*')
      .eq('email', normalizedEmail)
      .like('uid', 'invited-%')
      .maybeSingle();

    if (invitedRow) {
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

export async function seedOrganizationDefaults(params: {
  orgId: number;
  ownerUserId: number;
  ownerEmail: string;
  ownerUid: string;
  appProfile: string;
  correlationId: string;
}): Promise<number> {
  const supabase = getSupabaseAdmin();
  await ensurePermissionCatalog();

  const { data: allPerms, error: permErr } = await supabase.from('permissions').select('*');
  if (permErr) throw new Error('Failed to load permission catalog.');

  const { data: ownerRole, error: r1Err } = await supabase
    .from('roles')
    .insert({
      organization_id: params.orgId,
      key: 'owner',
      name: 'Organization Owner',
      description: 'Full administrative control over organization, RBAC, and modules',
    })
    .select()
    .single();
  if (r1Err || !ownerRole) throw new Error('Failed to create owner role.');

  const { data: operatorRole } = await supabase
    .from('roles')
    .insert({
      organization_id: params.orgId,
      key: 'operator',
      name: 'Operator',
      description: 'Read/write tenant records and inspect audit & notifications',
    })
    .select()
    .single();

  const { data: viewerRole } = await supabase
    .from('roles')
    .insert({
      organization_id: params.orgId,
      key: 'viewer',
      name: 'Viewer',
      description: 'Read-only access to tenant records',
    })
    .select()
    .single();

  const permsList = allPerms ?? [];
  if (permsList.length > 0) {
    await supabase.from('role_permissions').insert(
      permsList.map((p) => ({
        role_id: ownerRole.id,
        permission_id: p.id,
      })),
    );

    if (operatorRole) {
      const operatorKeys = new Set([
        'records.read',
        'records.write',
        'audit.read',
        'notifications.send',
        'leads.create',
        'employees.read',
      ]);
      const opPerms = permsList.filter((p) => operatorKeys.has(String(p.key)));
      if (opPerms.length > 0) {
        await supabase.from('role_permissions').insert(
          opPerms.map((p) => ({
            role_id: operatorRole.id,
            permission_id: p.id,
          })),
        );
      }
    }

    if (viewerRole) {
      const vwPerms = permsList.filter((p) => String(p.key) === 'records.read');
      if (vwPerms.length > 0) {
        await supabase.from('role_permissions').insert(
          vwPerms.map((p) => ({
            role_id: viewerRole.id,
            permission_id: p.id,
          })),
        );
      }
    }
  }

  const { data: membership, error: memErr } = await supabase
    .from('organization_memberships')
    .insert({
      organization_id: params.orgId,
      user_id: params.ownerUserId,
      status: 'active',
    })
    .select()
    .single();
  if (memErr || !membership) throw new Error('Failed to create owner membership.');

  await supabase.from('membership_roles').insert({
    membership_id: membership.id,
    role_id: ownerRole.id,
  });

  await supabase.from('tenant_modules').insert(
    DEFAULT_VARIATION_MODULES.map((mod) => ({
      organization_id: params.orgId,
      module_key: mod.moduleKey,
      enabled:
        mod.moduleKey === 'core.records' ||
        (params.appProfile === 'leadflow' && mod.moduleKey === 'variation.leadflow') ||
        (params.appProfile === 'hrflow' && mod.moduleKey === 'variation.hrflow'),
      config_json: mod.configJson,
    })),
  );

  const { data: starterRecord } = await supabase
    .from('tenant_records')
    .insert({
      organization_id: params.orgId,
      module_key:
        params.appProfile === 'leadflow'
          ? 'variation.leadflow'
          : params.appProfile === 'hrflow'
            ? 'variation.hrflow'
            : 'core.records',
      title:
        params.appProfile === 'leadflow'
          ? 'HVAC Estimate — Northside Plaza'
          : params.appProfile === 'hrflow'
            ? 'Employee Onboarding — Engineering'
            : 'Baseline Tenant Record',
      status: 'active',
      data_json: {
        template: params.appProfile,
        owner: params.ownerEmail,
      },
      created_by_uid: params.ownerUid,
    })
    .select()
    .single();

  await supabase.from('outbox_events').insert({
    event_id: crypto.randomUUID(),
    organization_id: params.orgId,
    event_type: 'organization.provisioned',
    version: '1.0',
    correlation_id: params.correlationId,
    payload_json: {
      organization_id: params.orgId,
      app_profile: params.appProfile,
      starter_record_id: starterRecord?.id ?? null,
    },
    status: 'completed',
    attempts: 1,
    processed_at: new Date().toISOString(),
  });

  await supabase.from('notification_records').insert({
    organization_id: params.orgId,
    channel: 'in-app',
    recipient: params.ownerEmail,
    subject: 'Workspace Foundation Provisioned',
    body: `Tenant workspace initialized with ${params.appProfile} profile and RBAC defaults.`,
    status: 'delivered',
    correlation_id: params.correlationId,
  });

  await supabase.from('integration_records').insert({
    organization_id: params.orgId,
    adapter_key: 'webhook.outbound',
    endpoint: 'https://events.example.internal/forgecore-hook',
    status: 'configured',
    attempts: 0,
    last_outcome: 'Adapter registered; ready for outbox dispatch.',
    correlation_id: params.correlationId,
  });

  await recordAuditEvent({
    organizationId: params.orgId,
    actorUserId: params.ownerUserId,
    actorEmail: params.ownerEmail,
    action: 'ORGANIZATION_CREATED',
    resourceType: 'organization',
    resourceId: String(params.orgId),
    correlationId: params.correlationId,
    metadata: { app_profile: params.appProfile },
  });

  return Number(membership.id);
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

  const { data: coreOrg, error: coreErr } = await supabase
    .from('organizations')
    .insert({
      name: 'ForgeCore Base Workspace',
      slug: `core-${shortUid}-${Date.now()}`,
      app_profile: 'core',
      settings_json: { environment: 'foundation', isolation: 'strict' },
    })
    .select()
    .single();
  if (coreErr || !coreOrg) throw new Error('Failed to create starter workspace.');

  await seedOrganizationDefaults({
    orgId: Number(coreOrg.id),
    ownerUserId: params.userId,
    ownerEmail: params.email,
    ownerUid: params.uid,
    appProfile: 'core',
    correlationId: params.correlationId,
  });

  const { data: leadOrg, error: leadErr } = await supabase
    .from('organizations')
    .insert({
      name: 'LeadFlow Sandbox Tenant',
      slug: `leadflow-${shortUid}-${Date.now() + 1}`,
      app_profile: 'leadflow',
      settings_json: { environment: 'variation-demo', domain: 'HVAC & Plumbing Leads' },
    })
    .select()
    .single();
  if (leadErr || !leadOrg) throw new Error('Failed to create sandbox tenant.');

  await seedOrganizationDefaults({
    orgId: Number(leadOrg.id),
    ownerUserId: params.userId,
    ownerEmail: params.email,
    ownerUid: params.uid,
    appProfile: 'leadflow',
    correlationId: params.correlationId,
  });
}
