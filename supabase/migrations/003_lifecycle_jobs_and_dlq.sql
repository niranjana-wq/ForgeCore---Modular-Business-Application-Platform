-- 003_lifecycle_jobs_and_dlq.sql
-- Adds revoked membership state, background jobs, idempotent event deduplication,
-- module lifecycle installations, notification preferences, idempotency keys,
-- encrypted integration credentials, and session revocation.

-- 1. Support 'revoked' membership status
alter table public.organization_memberships
  drop constraint if exists organization_memberships_status_check;
alter table public.organization_memberships
  add constraint organization_memberships_status_check
  check (status in ('invited', 'active', 'suspended', 'revoked'));

-- 2. Explicit soft deletion support on tenant_records
alter table public.tenant_records
  add column if not exists deleted_at timestamptz;
create index if not exists idx_tenant_records_org_active
  on public.tenant_records(organization_id, module_key)
  where deleted_at is null;

-- 3. Outbox dead-letter and retry scheduling
alter table public.outbox_events
  drop constraint if exists outbox_events_status_check;
alter table public.outbox_events
  add constraint outbox_events_status_check
  check (status in ('pending', 'processing', 'completed', 'failed', 'dead_letter'));
alter table public.outbox_events
  add column if not exists max_attempts integer not null default 5,
  add column if not exists next_attempt_at timestamptz not null default now();
create index if not exists idx_outbox_pending_schedule
  on public.outbox_events(organization_id, status, next_attempt_at);

-- 4. Idempotent event consumer deduplication
create table if not exists public.processed_events (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  consumer_name text not null,
  event_id text not null,
  processed_at timestamptz not null default now(),
  unique (consumer_name, event_id)
);
create index if not exists idx_processed_events_org
  on public.processed_events(organization_id, processed_at desc);

-- 5. Durable tenant-aware background jobs
create table if not exists public.background_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id bigint not null references public.organizations(id) on delete cascade,
  job_type text not null,
  idempotency_key text not null,
  correlation_id text not null,
  payload_json jsonb not null default '{}'::jsonb,
  status text not null default 'queued'
    check (status in ('queued', 'leased', 'running', 'completed', 'failed', 'dead_letter', 'cancelled')),
  attempts integer not null default 0,
  max_attempts integer not null default 5,
  lease_owner text,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  timeout_ms integer not null default 15000,
  scheduled_at timestamptz not null default now(),
  completed_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  unique (organization_id, job_type, idempotency_key)
);
create index if not exists idx_background_jobs_claim
  on public.background_jobs(organization_id, status, scheduled_at);

-- 6. Notification channels (including sms) and recipient preferences
alter table public.notification_records
  drop constraint if exists notification_records_channel_check;
alter table public.notification_records
  add constraint notification_records_channel_check
  check (channel in ('in-app', 'email', 'sms'));

alter table public.notification_records
  drop constraint if exists notification_records_status_check;
alter table public.notification_records
  add constraint notification_records_status_check
  check (status in ('queued', 'delivered', 'failed', 'retried'));

create table if not exists public.notification_preferences (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  recipient text not null,
  channel text not null check (channel in ('in-app', 'email', 'sms')),
  unsubscribed boolean not null default false,
  updated_at timestamptz not null default now(),
  unique (organization_id, recipient, channel)
);

-- 7. Encrypted integration credentials
alter table public.integration_records
  add column if not exists credentials_encrypted text;

-- 8. Formal module installations
create table if not exists public.module_installations (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  module_id text not null,
  version text not null default '1.0.0',
  state text not null default 'installed'
    check (state in ('installed', 'enabled', 'disabled', 'uninstalled')),
  manifest_json jsonb not null default '{}'::jsonb,
  data_preserved boolean not null default true,
  updated_at timestamptz not null default now(),
  unique (organization_id, module_id)
);

-- 9. API Idempotency keys
create table if not exists public.idempotency_keys (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  idempotency_key text not null,
  request_hash text not null,
  response_status integer not null,
  response_body_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours'),
  unique (organization_id, idempotency_key)
);

-- 10. Revoked sessions
create table if not exists public.revoked_sessions (
  id bigserial primary key,
  token_hash text not null unique,
  user_uid text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
