-- 015_m4_worker_routing.down.sql
-- Rollback Milestone M4 worker routing columns and restore M1 RPC signatures

drop function if exists public.tx_claim_background_jobs(
  text, integer, integer, bigint, text, text, jsonb
);

create or replace function public.tx_claim_background_jobs(
  p_worker_id text,
  p_limit integer default 20,
  p_lease_seconds integer default 30,
  p_organization_id bigint default null
)
returns setof public.background_jobs
language plpgsql
security definer
set search_path = public
as $$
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

drop function if exists public.tx_upsert_worker_heartbeat(
  text, text, integer, text, integer, integer, jsonb, integer, integer, integer, integer, text, text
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
  p_outbox_failed_delta integer default 0
)
returns public.worker_nodes
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.worker_nodes%rowtype;
begin
  insert into public.worker_nodes (
    worker_id,
    hostname,
    pid,
    status,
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

revoke all on function public.tx_claim_background_jobs(text, integer, integer, bigint) from public, anon, authenticated;
revoke all on function public.tx_upsert_worker_heartbeat(text, text, integer, text, integer, integer, jsonb, integer, integer, integer, integer) from public, anon, authenticated;

drop index if exists public.idx_worker_nodes_mode_device;
alter table public.worker_nodes
  drop column if exists device_id,
  drop column if exists worker_mode;

drop index if exists public.idx_background_jobs_routing_claim;
alter table public.background_jobs
  drop column if exists required_capabilities,
  drop column if exists target_device_id,
  drop column if exists execution_target;
