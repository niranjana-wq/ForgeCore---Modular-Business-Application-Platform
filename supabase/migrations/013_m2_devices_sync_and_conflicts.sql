-- 013_m2_devices_sync_and_conflicts.sql
-- Adds optimistic record versioning, multi-device pairing registry, and sync conflict queue.

alter table public.tenant_records
  add column if not exists version integer not null default 1;

create index if not exists idx_tenant_records_org_updated_at
  on public.tenant_records (organization_id, updated_at desc, id desc);

drop function if exists public.tx_update_tenant_record(bigint, bigint, text, text, boolean, jsonb, bigint, text, text, jsonb, jsonb);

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
  p_audit_metadata jsonb default '{}'::jsonb,
  p_expected_version integer default null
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
  select *
    into v_rec
    from public.tenant_records
   where id = p_record_id
     and organization_id = p_organization_id
     and deleted_at is null
   for update;

  if not found then
    raise exception 'RECORD_NOT_FOUND';
  end if;

  if p_expected_version is not null and v_rec.version <> p_expected_version then
    raise exception 'VERSION_CONFLICT:%', v_rec.version;
  end if;

  update public.tenant_records
     set updated_at = now(),
         version = version + 1,
         title = coalesce(p_title, title),
         status = coalesce(p_status, status),
         data_json = case when p_has_data_json then coalesce(p_data_json, '{}'::jsonb) else data_json end
   where id = p_record_id
     and organization_id = p_organization_id
     and deleted_at is null
  returning * into v_rec;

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
    coalesce(p_audit_metadata, '{}'::jsonb) || jsonb_build_object('version', v_rec.version)
  );

  return to_jsonb(v_rec);
end;
$$;

revoke all on function public.tx_update_tenant_record(bigint, bigint, text, text, boolean, jsonb, bigint, text, text, jsonb, jsonb, integer) from public, anon, authenticated;

create table if not exists public.paired_devices (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  user_id bigint not null references public.users(id) on delete cascade,
  device_id text not null,
  device_name text not null,
  platform text not null check (platform in ('web', 'mobile', 'desktop')),
  status text not null default 'pending' check (status in ('pending', 'paired', 'revoked')),
  pairing_code_hash text,
  pairing_expires_at timestamptz,
  capabilities_json jsonb not null default '{}'::jsonb,
  last_seen_at timestamptz,
  created_at timestamptz not null default now(),
  unique (organization_id, device_id)
);

create index if not exists idx_paired_devices_org_status
  on public.paired_devices (organization_id, status, created_at desc);

create index if not exists idx_paired_devices_code_hash
  on public.paired_devices (organization_id, pairing_code_hash)
  where pairing_code_hash is not null;

create table if not exists public.sync_conflicts (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  record_id bigint not null references public.tenant_records(id) on delete cascade,
  device_id text not null,
  base_version integer not null,
  server_version integer not null,
  client_payload_json jsonb not null default '{}'::jsonb,
  server_payload_json jsonb not null default '{}'::jsonb,
  status text not null default 'open' check (status in ('open', 'resolved_local', 'resolved_server', 'merged', 'dismissed')),
  resolved_by_uid text,
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_sync_conflicts_org_status
  on public.sync_conflicts (organization_id, status, id desc);

alter table public.paired_devices enable row level security;
alter table public.sync_conflicts enable row level security;

revoke all on table public.paired_devices from anon, authenticated;
revoke all on table public.sync_conflicts from anon, authenticated;
