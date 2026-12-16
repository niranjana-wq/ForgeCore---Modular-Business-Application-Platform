-- 012_m1_observability_workers_and_scale.sql
-- Milestone M1:
-- 1. Trace context (trace_id, traceparent) across outbox_events, background_jobs, notification_records, audit_logs
-- 2. Cursor/keyset pagination and queue polling composite indexes
-- 3. Multi-machine worker registry (worker_nodes) with heartbeat tracking
-- 4. Shared rate-limit buckets (rate_limit_buckets) for horizontal API scaling
-- 5. SQL atomic FOR UPDATE SKIP LOCKED claiming RPCs and lease heartbeat RPC

-- 1. Trace context columns + sparse trace_id indexes
alter table public.outbox_events
  add column if not exists trace_id text,
  add column if not exists traceparent text;

alter table public.background_jobs
  add column if not exists trace_id text,
  add column if not exists traceparent text;

alter table public.notification_records
  add column if not exists trace_id text,
  add column if not exists traceparent text;

alter table public.audit_logs
  add column if not exists trace_id text,
  add column if not exists traceparent text;

create index if not exists idx_outbox_events_org_trace
  on public.outbox_events (organization_id, trace_id)
  where trace_id is not null;

create index if not exists idx_background_jobs_org_trace
  on public.background_jobs (organization_id, trace_id)
  where trace_id is not null;

create index if not exists idx_notification_records_org_trace
  on public.notification_records (organization_id, trace_id)
  where trace_id is not null;

create index if not exists idx_audit_logs_org_trace
  on public.audit_logs (organization_id, trace_id)
  where trace_id is not null;

-- 2. Keyset pagination & queue depth/claim indexes
create index if not exists idx_tenant_records_org_active_id_desc
  on public.tenant_records (organization_id, id desc)
  where deleted_at is null;

create index if not exists idx_audit_logs_org_id_desc
  on public.audit_logs (organization_id, id desc);

create index if not exists idx_notification_records_org_id_desc
  on public.notification_records (organization_id, id desc);

create index if not exists idx_outbox_events_queue_claim
  on public.outbox_events (status, next_attempt_at, id);

create index if not exists idx_background_jobs_queue_claim
  on public.background_jobs (status, scheduled_at, created_at);

-- 3. Multi-machine worker_nodes registry (backend-only via SUPABASE_SERVICE_ROLE_KEY)
create table if not exists public.worker_nodes (
  worker_id text primary key,
  hostname text not null default '',
  pid integer not null default 0,
  status text not null default 'online' check (status in ('online', 'draining', 'stopped')),
  capabilities_json jsonb not null default '{}'::jsonb,
  poll_interval_ms integer not null default 5000 check (poll_interval_ms >= 100),
  lease_seconds integer not null default 30 check (lease_seconds >= 5),
  jobs_completed bigint not null default 0,
  jobs_failed bigint not null default 0,
  outbox_completed bigint not null default 0,
  outbox_failed bigint not null default 0,
  last_heartbeat_at timestamptz not null default now(),
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_worker_nodes_status_heartbeat
  on public.worker_nodes (status, last_heartbeat_at desc);

alter table public.worker_nodes enable row level security;
revoke all on table public.worker_nodes from anon, authenticated;

-- 4. Distributed rate limit buckets (backend-only via SUPABASE_SERVICE_ROLE_KEY)
create table if not exists public.rate_limit_buckets (
  bucket_key text primary key,
  window_started_at timestamptz not null default now(),
  reset_at timestamptz not null,
  hit_count integer not null default 1 check (hit_count >= 0)
);

create index if not exists idx_rate_limit_buckets_reset
  on public.rate_limit_buckets (reset_at);

alter table public.rate_limit_buckets enable row level security;
revoke all on table public.rate_limit_buckets from anon, authenticated;

-- 5. SQL atomic claiming, heartbeat, and distributed rate limit RPCs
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

create or replace function public.tx_claim_outbox_events(
  p_worker_id text,
  p_limit integer default 50,
  p_lease_seconds integer default 30,
  p_organization_id bigint default null
)
returns setof public.outbox_events
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  with candidates as (
    select e.id
      from public.outbox_events e
     where (p_organization_id is null or e.organization_id = p_organization_id)
       and (
         (e.status in ('pending', 'failed') and (e.next_attempt_at is null or e.next_attempt_at <= now()))
         or (e.status = 'processing' and e.next_attempt_at is not null and e.next_attempt_at <= now())
       )
     order by e.id asc
     limit greatest(1, least(coalesce(p_limit, 50), 200))
     for update skip locked
  )
  update public.outbox_events oe
     set status = 'processing',
         next_attempt_at = now() + make_interval(secs => greatest(coalesce(p_lease_seconds, 30), 5))
    from candidates c
   where oe.id = c.id
  returning oe.*;
end;
$$;

create or replace function public.tx_heartbeat_background_job(
  p_job_id uuid,
  p_worker_id text,
  p_lease_seconds integer default 30
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.background_jobs
     set lease_expires_at = now() + make_interval(secs => greatest(coalesce(p_lease_seconds, 30), 5)),
         heartbeat_at = now()
   where id = p_job_id
     and status = 'running'
     and lease_owner = p_worker_id;

  return found;
end;
$$;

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

create or replace function public.tx_consume_rate_limit(
  p_bucket_key text,
  p_window_ms integer,
  p_max_requests integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_window interval := (greatest(coalesce(p_window_ms, 60000), 1000) || ' milliseconds')::interval;
  v_row public.rate_limit_buckets%rowtype;
  v_max integer := greatest(coalesce(p_max_requests, 1), 1);
begin
  delete from public.rate_limit_buckets
   where bucket_key in (
     select b.bucket_key
       from public.rate_limit_buckets b
      where b.reset_at <= v_now
      limit 25
   );

  insert into public.rate_limit_buckets (bucket_key, window_started_at, reset_at, hit_count)
  values (p_bucket_key, v_now, v_now + v_window, 1)
  on conflict (bucket_key) do update
     set hit_count = case
                       when public.rate_limit_buckets.reset_at <= v_now then 1
                       else public.rate_limit_buckets.hit_count + 1
                     end,
         window_started_at = case
                               when public.rate_limit_buckets.reset_at <= v_now then v_now
                               else public.rate_limit_buckets.window_started_at
                             end,
         reset_at = case
                      when public.rate_limit_buckets.reset_at <= v_now then v_now + v_window
                      else public.rate_limit_buckets.reset_at
                    end
  returning * into v_row;

  return jsonb_build_object(
    'allowed', v_row.hit_count <= v_max,
    'count', v_row.hit_count,
    'remaining', greatest(0, v_max - v_row.hit_count),
    'resetAtMs', floor(extract(epoch from v_row.reset_at) * 1000)::bigint
  );
end;
$$;

revoke all on function public.tx_claim_background_jobs(text, integer, integer, bigint) from public, anon, authenticated;
revoke all on function public.tx_claim_outbox_events(text, integer, integer, bigint) from public, anon, authenticated;
revoke all on function public.tx_heartbeat_background_job(uuid, text, integer) from public, anon, authenticated;
revoke all on function public.tx_upsert_worker_heartbeat(text, text, integer, text, integer, integer, jsonb, integer, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.tx_consume_rate_limit(text, integer, integer) from public, anon, authenticated;
