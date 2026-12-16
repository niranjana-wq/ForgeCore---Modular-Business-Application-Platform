-- 008_transactional_rpcs.sql
-- Transactional PL/pgSQL RPC functions invoked via supabase.rpc() so multi-table
-- mutations + outbox events + audit logs succeed or roll back atomically in one transaction.

create or replace function public.tx_create_tenant_record(
  p_organization_id bigint,
  p_module_key text,
  p_title text,
  p_status text,
  p_data_json jsonb,
  p_created_by_uid text,
  p_actor_user_id bigint,
  p_actor_email text,
  p_correlation_id text,
  p_event_id text,
  p_extra_events jsonb default '[]'::jsonb,
  p_audit_metadata jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rec public.tenant_records%rowtype;
  v_evt jsonb;
begin
  insert into public.tenant_records (
    organization_id, module_key, title, status, data_json, created_by_uid
  ) values (
    p_organization_id,
    p_module_key,
    p_title,
    p_status,
    coalesce(p_data_json, '{}'::jsonb),
    p_created_by_uid
  )
  returning * into v_rec;

  insert into public.outbox_events (
    event_id, organization_id, event_type, version, correlation_id, payload_json, status, attempts
  ) values (
    p_event_id,
    p_organization_id,
    'record.created',
    '1.0',
    p_correlation_id,
    jsonb_build_object('record_id', v_rec.id, 'module_key', p_module_key, 'title', p_title),
    'pending',
    0
  );

  for v_evt in
    select value from jsonb_array_elements(coalesce(p_extra_events, '[]'::jsonb))
  loop
    insert into public.outbox_events (
      event_id, organization_id, event_type, version, correlation_id, payload_json, status, attempts
    ) values (
      v_evt->>'event_id',
      p_organization_id,
      v_evt->>'event_type',
      '1.0',
      p_correlation_id,
      coalesce(v_evt->'payload_json', '{}'::jsonb) || jsonb_build_object('record_id', v_rec.id),
      'pending',
      0
    );
  end loop;

  insert into public.audit_logs (
    organization_id, actor_user_id, actor_email, action, resource_type, resource_id, correlation_id, metadata_json
  ) values (
    p_organization_id,
    p_actor_user_id,
    p_actor_email,
    'RECORD_CREATED',
    'tenant_record',
    v_rec.id::text,
    p_correlation_id,
    coalesce(p_audit_metadata, '{}'::jsonb)
  );

  return to_jsonb(v_rec);
end;
$$;

create or replace function public.tx_update_tenant_record(
  p_organization_id bigint,
  p_record_id bigint,
  p_title text,
  p_status text,
  p_has_data_json boolean,
  p_data_json jsonb,
  p_actor_user_id bigint,
  p_actor_email text,
  p_correlation_id text,
  p_events jsonb default '[]'::jsonb,
  p_audit_metadata jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rec public.tenant_records%rowtype;
  v_evt jsonb;
begin
  update public.tenant_records
     set updated_at = now(),
         title = coalesce(p_title, title),
         status = coalesce(p_status, status),
         data_json = case when p_has_data_json then coalesce(p_data_json, '{}'::jsonb) else data_json end
   where id = p_record_id
     and organization_id = p_organization_id
     and deleted_at is null
  returning * into v_rec;

  if not found then
    raise exception 'RECORD_NOT_FOUND';
  end if;

  for v_evt in
    select value from jsonb_array_elements(coalesce(p_events, '[]'::jsonb))
  loop
    insert into public.outbox_events (
      event_id, organization_id, event_type, version, correlation_id, payload_json, status, attempts
    ) values (
      v_evt->>'event_id',
      p_organization_id,
      v_evt->>'event_type',
      '1.0',
      p_correlation_id,
      coalesce(v_evt->'payload_json', '{}'::jsonb) || jsonb_build_object('record_id', v_rec.id),
      'pending',
      0
    );
  end loop;

  insert into public.audit_logs (
    organization_id, actor_user_id, actor_email, action, resource_type, resource_id, correlation_id, metadata_json
  ) values (
    p_organization_id,
    p_actor_user_id,
    p_actor_email,
    'RECORD_UPDATED',
    'tenant_record',
    v_rec.id::text,
    p_correlation_id,
    coalesce(p_audit_metadata, '{}'::jsonb)
  );

  return to_jsonb(v_rec);
end;
$$;

create or replace function public.tx_delete_tenant_record(
  p_organization_id bigint,
  p_record_id bigint,
  p_actor_user_id bigint,
  p_actor_email text,
  p_correlation_id text,
  p_event_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rec public.tenant_records%rowtype;
begin
  update public.tenant_records
     set deleted_at = now(),
         updated_at = now()
   where id = p_record_id
     and organization_id = p_organization_id
     and deleted_at is null
  returning * into v_rec;

  if not found then
    raise exception 'RECORD_NOT_FOUND';
  end if;

  insert into public.outbox_events (
    event_id, organization_id, event_type, version, correlation_id, payload_json, status, attempts
  ) values (
    p_event_id,
    p_organization_id,
    'record.deleted',
    '1.0',
    p_correlation_id,
    jsonb_build_object('record_id', v_rec.id, 'module_key', v_rec.module_key, 'title', v_rec.title),
    'pending',
    0
  );

  insert into public.audit_logs (
    organization_id, actor_user_id, actor_email, action, resource_type, resource_id, correlation_id, metadata_json
  ) values (
    p_organization_id,
    p_actor_user_id,
    p_actor_email,
    'RECORD_DELETED',
    'tenant_record',
    v_rec.id::text,
    p_correlation_id,
    jsonb_build_object('module_key', v_rec.module_key, 'soft_deleted', true)
  );

  return jsonb_build_object('deleted', true, 'id', v_rec.id, 'deleted_at', v_rec.deleted_at);
end;
$$;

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
    insert into public.permissions (key, scope, description)
    values (
      v_perm->>'key',
      coalesce(v_perm->>'scope', 'core'),
      coalesce(v_perm->>'description', '')
    )
    on conflict (key) do nothing;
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
  select v_owner_role_id, p.id from public.permissions p
  on conflict (role_id, permission_id) do nothing;

  insert into public.role_permissions (role_id, permission_id)
  select v_operator_role_id, p.id
    from public.permissions p
   where p.key in (
     'records.read', 'records.write', 'audit.read', 'notifications.send',
     'leads.read', 'leads.create', 'leads.estimate', 'employees.read', 'leave.request', 'attendance.record'
   )
  on conflict (role_id, permission_id) do nothing;

  insert into public.role_permissions (role_id, permission_id)
  select v_viewer_role_id, p.id
    from public.permissions p
   where p.key = 'records.read'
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

create or replace function public.tx_invite_member(
  p_organization_id bigint,
  p_email text,
  p_display_name text,
  p_role_id bigint,
  p_max_members integer,
  p_actor_user_id bigint,
  p_actor_email text,
  p_correlation_id text,
  p_event_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id bigint;
  v_existing_mem_id bigint;
  v_member_count integer;
  v_mem public.organization_memberships%rowtype;
  v_valid_role_id bigint;
  v_norm_email text := lower(trim(p_email));
begin
  select id into v_user_id
    from public.users
   where lower(email) = v_norm_email
   limit 1;

  if v_user_id is null then
    insert into public.users (uid, email, display_name)
    values ('invited-' || gen_random_uuid()::text, v_norm_email, p_display_name)
    returning id into v_user_id;
  end if;

  select id into v_existing_mem_id
    from public.organization_memberships
   where organization_id = p_organization_id
     and user_id = v_user_id
   limit 1;

  if v_existing_mem_id is not null then
    raise exception 'ALREADY_MEMBER';
  end if;

  select count(*)::integer into v_member_count
    from public.organization_memberships
   where organization_id = p_organization_id;

  if v_member_count >= p_max_members then
    raise exception 'QUOTA_EXCEEDED:%', v_member_count;
  end if;

  insert into public.organization_memberships (organization_id, user_id, status)
  values (p_organization_id, v_user_id, 'invited')
  returning * into v_mem;

  if p_role_id is not null and p_role_id > 0 then
    select id into v_valid_role_id
      from public.roles
     where id = p_role_id
       and organization_id = p_organization_id
     limit 1;
    if v_valid_role_id is not null then
      insert into public.membership_roles (membership_id, role_id)
      values (v_mem.id, v_valid_role_id)
      on conflict (membership_id, role_id) do nothing;
    end if;
  end if;

  insert into public.outbox_events (
    event_id, organization_id, event_type, version, correlation_id, payload_json, status, attempts
  ) values (
    p_event_id,
    p_organization_id,
    'member.invited',
    '1.0',
    p_correlation_id,
    jsonb_build_object('membership_id', v_mem.id, 'email', v_norm_email),
    'pending',
    0
  );

  insert into public.audit_logs (
    organization_id, actor_user_id, actor_email, action, resource_type, resource_id, correlation_id, metadata_json
  ) values (
    p_organization_id,
    p_actor_user_id,
    p_actor_email,
    'MEMBER_INVITED',
    'organization_membership',
    v_mem.id::text,
    p_correlation_id,
    jsonb_build_object('invited_email', v_norm_email)
  );

  return jsonb_build_object('membership', to_jsonb(v_mem), 'target_user_id', v_user_id);
end;
$$;

create or replace function public.tx_import_tenant_data(
  p_organization_id bigint,
  p_actor_user_id bigint,
  p_actor_email text,
  p_actor_uid text,
  p_correlation_id text,
  p_event_id text,
  p_max_records integer,
  p_modules jsonb,
  p_records jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_mod jsonb;
  v_rec jsonb;
  v_mod_key text;
  v_title text;
  v_dedup text;
  v_modules_restored integer := 0;
  v_records_restored integer := 0;
  v_skipped integer := 0;
  v_current_records integer := 0;
  v_seen_keys text[] := array[]::text[];
  v_pending_records jsonb[] := array[]::jsonb[];
  v_item jsonb;
begin
  for v_mod in
    select value from jsonb_array_elements(coalesce(p_modules, '[]'::jsonb))
  loop
    v_mod_key := trim(coalesce(v_mod->>'module_key', ''));
    continue when v_mod_key = '';
    insert into public.tenant_modules (organization_id, module_key, enabled, config_json, updated_at)
    values (
      p_organization_id,
      v_mod_key,
      coalesce((v_mod->>'enabled')::boolean, false),
      coalesce(v_mod->'config_json', '{}'::jsonb),
      now()
    )
    on conflict (organization_id, module_key) do update
      set enabled = excluded.enabled,
          config_json = excluded.config_json,
          updated_at = excluded.updated_at;
    v_modules_restored := v_modules_restored + 1;
  end loop;

  select coalesce(array_agg(module_key || '::' || lower(title)), array[]::text[])
    into v_seen_keys
    from public.tenant_records
   where organization_id = p_organization_id
     and deleted_at is null;

  for v_rec in
    select value from jsonb_array_elements(coalesce(p_records, '[]'::jsonb))
  loop
    v_mod_key := trim(coalesce(v_rec->>'module_key', 'core.records'));
    v_title := left(trim(coalesce(v_rec->>'title', '')), 200);
    continue when v_title = '';
    v_dedup := v_mod_key || '::' || lower(v_title);
    if v_dedup = any(v_seen_keys) then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    v_seen_keys := array_append(v_seen_keys, v_dedup);
    v_pending_records := array_append(
      v_pending_records,
      jsonb_build_object(
        'module_key', v_mod_key,
        'title', v_title,
        'status', coalesce(nullif(trim(v_rec->>'status'), ''), 'open'),
        'data_json', coalesce(v_rec->'data_json', '{}'::jsonb)
      )
    );
  end loop;

  select count(*)::integer into v_current_records
    from public.tenant_records
   where organization_id = p_organization_id
     and deleted_at is null;

  if v_current_records + coalesce(array_length(v_pending_records, 1), 0) > p_max_records then
    raise exception 'QUOTA_EXCEEDED:%:%', v_current_records, coalesce(array_length(v_pending_records, 1), 0);
  end if;

  if array_length(v_pending_records, 1) is not null then
    foreach v_item in array v_pending_records
    loop
      insert into public.tenant_records (
        organization_id, module_key, title, status, data_json, created_by_uid
      ) values (
        p_organization_id,
        v_item->>'module_key',
        v_item->>'title',
        v_item->>'status',
        coalesce(v_item->'data_json', '{}'::jsonb),
        p_actor_uid
      );
      v_records_restored := v_records_restored + 1;
    end loop;
  end if;

  insert into public.outbox_events (
    event_id, organization_id, event_type, version, correlation_id, payload_json, status, attempts
  ) values (
    p_event_id,
    p_organization_id,
    'tenant.backup_restored',
    '1.0',
    p_correlation_id,
    jsonb_build_object(
      'records_restored', v_records_restored,
      'skipped_duplicates', v_skipped,
      'modules_restored', v_modules_restored
    ),
    'pending',
    0
  );

  insert into public.audit_logs (
    organization_id, actor_user_id, actor_email, action, resource_type, resource_id, correlation_id, metadata_json
  ) values (
    p_organization_id,
    p_actor_user_id,
    p_actor_email,
    'TENANT_DATA_RESTORED',
    'organization',
    p_organization_id::text,
    p_correlation_id,
    jsonb_build_object(
      'records_restored', v_records_restored,
      'skipped_duplicates', v_skipped,
      'modules_restored', v_modules_restored
    )
  );

  return jsonb_build_object(
    'recordsRestored', v_records_restored,
    'skippedDuplicates', v_skipped,
    'modulesRestored', v_modules_restored
  );
end;
$$;

revoke all on function public.tx_create_tenant_record(bigint, text, text, text, jsonb, text, bigint, text, text, text, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.tx_update_tenant_record(bigint, bigint, text, text, boolean, jsonb, bigint, text, text, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.tx_delete_tenant_record(bigint, bigint, bigint, text, text, text) from public, anon, authenticated;
revoke all on function public.tx_create_organization_with_defaults(text, text, text, jsonb, bigint, text, text, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.tx_invite_member(bigint, text, text, bigint, integer, bigint, text, text, text) from public, anon, authenticated;
revoke all on function public.tx_import_tenant_data(bigint, bigint, text, text, text, text, integer, jsonb, jsonb) from public, anon, authenticated;
