-- 009_org_scoped_permissions.sql
-- Scope custom registered permissions to the creating organization while keeping built-in core/app permissions global (organization_id is null).

alter table public.permissions
  add column if not exists organization_id bigint references public.organizations(id) on delete cascade;

alter table public.permissions
  drop constraint if exists permissions_key_key;

create unique index if not exists permissions_global_key_uidx
  on public.permissions (key)
  where organization_id is null;

create unique index if not exists permissions_org_key_uidx
  on public.permissions (organization_id, key)
  where organization_id is not null;

create index if not exists permissions_org_idx
  on public.permissions (organization_id)
  where organization_id is not null;

create or replace function public.tx_create_organization_with_defaults(
  p_name text,
  p_slug text,
  p_app_profile text,
  p_settings_json jsonb,
  p_owner_user_id bigint,
  p_owner_email text,
  p_owner_uid text,
  p_correlation_id text,
  p_event_id text,
  p_permissions jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org public.organizations%rowtype;
  v_owner_role_id bigint;
  v_operator_role_id bigint;
  v_viewer_role_id bigint;
  v_membership_id bigint;
  v_starter_rec_id bigint;
  v_perm jsonb;
  v_starter_module text;
  v_starter_title text;
  v_starter_status text;
begin
  for v_perm in
    select value from jsonb_array_elements(coalesce(p_permissions, '[]'::jsonb))
  loop
    insert into public.permissions (key, scope, description, organization_id)
    values (
      v_perm->>'key',
      coalesce(v_perm->>'scope', 'core'),
      coalesce(v_perm->>'description', ''),
      null
    )
    on conflict (key) where organization_id is null do nothing;
  end loop;

  insert into public.organizations (name, slug, app_profile, settings_json)
  values (p_name, p_slug, p_app_profile, coalesce(p_settings_json, '{}'::jsonb))
  returning * into v_org;

  insert into public.roles (organization_id, key, name, description)
  values (v_org.id, 'owner', 'Organization Owner', 'Full administrative control over organization, RBAC, and modules')
  returning id into v_owner_role_id;

  insert into public.roles (organization_id, key, name, description)
  values (v_org.id, 'operator', 'Operator', 'Read/write tenant records and inspect audit & notifications')
  returning id into v_operator_role_id;

  insert into public.roles (organization_id, key, name, description)
  values (v_org.id, 'viewer', 'Viewer', 'Read-only access to tenant records')
  returning id into v_viewer_role_id;

  insert into public.role_permissions (role_id, permission_id)
  select v_owner_role_id, p.id
    from public.permissions p
   where p.organization_id is null
  on conflict (role_id, permission_id) do nothing;

  insert into public.role_permissions (role_id, permission_id)
  select v_operator_role_id, p.id
    from public.permissions p
   where p.organization_id is null
     and p.key in (
       'records.read', 'records.write', 'audit.read', 'notifications.send',
       'leads.read', 'leads.create', 'leads.estimate', 'employees.read', 'leave.request', 'attendance.record'
     )
  on conflict (role_id, permission_id) do nothing;

  insert into public.role_permissions (role_id, permission_id)
  select v_viewer_role_id, p.id
    from public.permissions p
   where p.organization_id is null
     and p.key = 'records.read'
  on conflict (role_id, permission_id) do nothing;

  insert into public.organization_memberships (organization_id, user_id, status)
  values (v_org.id, p_owner_user_id, 'active')
  returning id into v_membership_id;

  insert into public.membership_roles (membership_id, role_id)
  values (v_membership_id, v_owner_role_id);

  insert into public.tenant_modules (organization_id, module_key, enabled, config_json)
  values
    (v_org.id, 'core.records', true, '{"label":"Core Records"}'::jsonb),
    (v_org.id, 'variation.leadflow', (p_app_profile = 'leadflow'), '{"label":"LeadFlow Variation"}'::jsonb),
    (v_org.id, 'variation.hrflow', (p_app_profile = 'hrflow'), '{"label":"HRFlow Variation"}'::jsonb);

  if p_app_profile = 'leadflow' then
    v_starter_module := 'variation.leadflow';
    v_starter_title := 'HVAC Estimate — Northside Plaza';
    v_starter_status := 'new';
  elsif p_app_profile = 'hrflow' then
    v_starter_module := 'variation.hrflow';
    v_starter_title := 'Employee Onboarding — Engineering';
    v_starter_status := 'submitted';
  else
    v_starter_module := 'core.records';
    v_starter_title := 'Baseline Tenant Record';
    v_starter_status := 'active';
  end if;

  insert into public.tenant_records (
    organization_id, module_key, title, status, data_json, created_by_uid
  ) values (
    v_org.id,
    v_starter_module,
    v_starter_title,
    v_starter_status,
    jsonb_build_object('template', p_app_profile, 'owner', p_owner_email),
    p_owner_uid
  )
  returning id into v_starter_rec_id;

  insert into public.outbox_events (
    event_id, organization_id, event_type, version, correlation_id, payload_json, status, attempts, processed_at
  ) values (
    p_event_id,
    v_org.id,
    'organization.provisioned',
    '1.0',
    p_correlation_id,
    jsonb_build_object('organization_id', v_org.id, 'app_profile', p_app_profile, 'starter_record_id', v_starter_rec_id),
    'completed',
    1,
    now()
  );

  insert into public.notification_records (
    organization_id, channel, recipient, subject, body, status, correlation_id
  ) values (
    v_org.id,
    'in-app',
    p_owner_email,
    'Workspace Foundation Provisioned',
    'Tenant workspace initialized with ' || p_app_profile || ' profile and RBAC defaults.',
    'delivered',
    p_correlation_id
  );

  insert into public.integration_records (
    organization_id, adapter_key, endpoint, status, attempts, last_outcome, correlation_id
  ) values (
    v_org.id,
    'webhook.outbound',
    'https://events.example.internal/forgecore-hook',
    'configured',
    0,
    'Adapter registered; ready for outbox dispatch.',
    p_correlation_id
  );

  insert into public.audit_logs (
    organization_id, actor_user_id, actor_email, action, resource_type, resource_id, correlation_id, metadata_json
  ) values (
    v_org.id,
    p_owner_user_id,
    p_owner_email,
    'ORGANIZATION_CREATED',
    'organization',
    v_org.id::text,
    p_correlation_id,
    jsonb_build_object('app_profile', p_app_profile)
  );

  return jsonb_build_object('organization', to_jsonb(v_org), 'membership_id', v_membership_id);
end;
$$;
