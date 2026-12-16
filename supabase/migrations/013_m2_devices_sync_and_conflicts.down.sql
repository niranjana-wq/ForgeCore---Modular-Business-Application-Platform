-- 013_m2_devices_sync_and_conflicts.down.sql

drop table if exists public.sync_conflicts;
drop table if exists public.paired_devices;

drop function if exists public.tx_update_tenant_record(bigint, bigint, text, text, boolean, jsonb, bigint, text, text, jsonb, jsonb, integer);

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

revoke all on function public.tx_update_tenant_record(bigint, bigint, text, text, boolean, jsonb, bigint, text, text, jsonb, jsonb) from public, anon, authenticated;

drop index if exists public.idx_tenant_records_org_updated_at;

alter table public.tenant_records
  drop column if exists version;
