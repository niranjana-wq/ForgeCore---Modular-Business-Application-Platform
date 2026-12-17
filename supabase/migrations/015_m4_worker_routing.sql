-- 015_m4_worker_routing.sql
-- Milestone M4: Local / Cloud Worker Routing & Capability-Based Claiming

alter table public.background_jobs
  add column if not exists execution_target text not null default 'any'
    check (execution_target in ('any', 'cloud', 'local')),
  add column if not exists target_device_id text,
  add column if not exists required_capabilities jsonb not null default '[]'::jsonb;

create index if not exists idx_background_jobs_routing_claim
  on public.background_jobs (execution_target, target_device_id, scheduled_at)
  where status in ('queued', 'failed');

alter table public.worker_nodes
  add column if not exists worker_mode text not null default 'cloud'
    check (worker_mode in ('cloud', 'local')),
  add column if not exists device_id text;

create index if not exists idx_worker_nodes_mode_device
  on public.worker_nodes (worker_mode, device_id);

-- Replace M1 signatures cleanly so existing positional/named callers stay compatible
drop function if exists public.tx_upsert_worker_heartbeat(
  text, text, integer, text, integer, integer, jsonb, integer, integer, integer, integer
);

create or replace function public.tx_upsert_worker_heartbeat(
  p_worker_id text,
  p_hostname text default '',
  p_pid integer default 0,
  p_status text default 'online',
  p_poll_interval_ms integer default 5000,
  p_lease_seconds integer default 30,
  p_capabilities_json jsonb default '{}'::jsonb,
  p_jobs_completed_delta integer default 0,
  p_jobs_failed_delta integer default 0,
  p_outbox_completed_delta integer default 0,
  p_outbox_failed_delta integer default 0,
  p_worker_mode text default 'cloud',
  p_device_id text default null
)
returns public.worker_nodes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.worker_nodes%rowtype;
  v_mode text := case when coalesce(p_worker_mode, 'cloud') = 'local' then 'local' else 'cloud' end;
begin
  insert into public.worker_nodes (
    worker_id,
    hostname,
    pid,
    status,
    worker_mode,
    device_id,
    capabilities_json,
    poll_interval_ms,
    lease_seconds,
    jobs_completed,
    jobs_failed,
    outbox_completed,
    outbox_failed,
    last_heartbeat_at,
    started_at,
    updated_at
  ) values (
    p_worker_id,
    coalesce(p_hostname, ''),
    coalesce(p_pid, 0),
    coalesce(p_status, 'online'),
    v_mode,
    nullif(trim(coalesce(p_device_id, '')), ''),
    coalesce(p_capabilities_json, '{}'::jsonb),
    greatest(coalesce(p_poll_interval_ms, 5000), 100),
    greatest(coalesce(p_lease_seconds, 30), 5),
    greatest(coalesce(p_jobs_completed_delta, 0), 0),
    greatest(coalesce(p_jobs_failed_delta, 0), 0),
    greatest(coalesce(p_outbox_completed_delta, 0), 0),
    greatest(coalesce(p_outbox_failed_delta, 0), 0),
    now(),
    now(),
    now()
  )
  on conflict (worker_id) do update
     set hostname = excluded.hostname,
         pid = excluded.pid,
         status = excluded.status,
         worker_mode = excluded.worker_mode,
         device_id = excluded.device_id,
         capabilities_json = excluded.capabilities_json,
         poll_interval_ms = excluded.poll_interval_ms,
         lease_seconds = excluded.lease_seconds,
         jobs_completed = public.worker_nodes.jobs_completed + greatest(coalesce(p_jobs_completed_delta, 0), 0),
         jobs_failed = public.worker_nodes.jobs_failed + greatest(coalesce(p_jobs_failed_delta, 0), 0),
         outbox_completed = public.worker_nodes.outbox_completed + greatest(coalesce(p_outbox_completed_delta, 0), 0),
         outbox_failed = public.worker_nodes.outbox_failed + greatest(coalesce(p_outbox_failed_delta, 0), 0),
         last_heartbeat_at = now(),
         updated_at = now()
  returning * into v_row;

  return v_row;
end;
$$;

drop function if exists public.tx_claim_background_jobs(text, integer, integer, bigint);

create or replace function public.tx_claim_background_jobs(
  p_worker_id text,
  p_limit integer default 20,
  p_lease_seconds integer default 30,
  p_organization_id bigint default null,
  p_worker_mode text default null,
  p_device_id text default null,
  p_capabilities jsonb default null
)
returns setof public.background_jobs
language plpgsql
security definer
set search_path = public
as $$
declare
  v_mode text := case
    when p_worker_mode is null then null
    when p_worker_mode = 'local' then 'local'
    else 'cloud'
  end;
  v_device text := nullif(trim(coalesce(p_device_id, '')), '');
begin
  return query
  with candidates as (
    select j.id
      from public.background_jobs j
     where (p_organization_id is null or j.organization_id = p_organization_id)
       and (
         (j.status in ('queued', 'failed') and j.scheduled_at <= now())
         or (j.status = 'running' and j.lease_expires_at is not null and j.lease_expires_at <= now())
       )
       and (
         v_mode is null
         or j.execution_target = 'any'
         or j.execution_target = v_mode
       )
       and (
         j.target_device_id is null
         or (v_device is not null and j.target_device_id = v_device)
       )
       and (
         j.required_capabilities = '[]'::jsonb
         or coalesce(p_capabilities, '[]'::jsonb) @> j.required_capabilities
       )
     order by j.scheduled_at asc, j.created_at asc
     limit greatest(1, least(coalesce(p_limit, 20), 100))
     for update skip locked
  )
  update public.background_jobs bj
     set status = 'running',
         attempts = bj.attempts + 1,
         lease_owner = p_worker_id,
         lease_expires_at = now() + make_interval(secs => greatest(coalesce(p_lease_seconds, 30), 5)),
         heartbeat_at = now()
    from candidates c
   where bj.id = c.id
  returning bj.*;
end;
$$;

revoke all on function public.tx_upsert_worker_heartbeat(
  text, text, integer, text, integer, integer, jsonb, integer, integer, integer, integer, text, text
) from public, anon, authenticated;

revoke all on function public.tx_claim_background_jobs(
  text, integer, integer, bigint, text, text, jsonb
) from public, anon, authenticated;
