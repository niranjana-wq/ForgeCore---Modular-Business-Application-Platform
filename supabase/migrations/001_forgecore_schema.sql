-- ForgeCore Multi-Tenant Foundation Schema for Supabase (PostgreSQL)
-- Run this migration in your Supabase SQL Editor before signing in.

-- 1. Internal user identity mapping (linked to auth.users)
create table if not exists public.users (
  id bigserial primary key,
  uid text not null unique,
  email text not null,
  display_name text not null,
  created_at timestamptz not null default now()
);

-- 2. Organizations (tenants)
create table if not exists public.organizations (
  id bigserial primary key,
  name text not null,
  slug text not null unique,
  app_profile text not null default 'core',
  settings_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- 3. Organization memberships
create table if not exists public.organization_memberships (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  user_id bigint not null references public.users(id) on delete cascade,
  status text not null default 'active' check (status in ('invited', 'active', 'suspended')),
  created_at timestamptz not null default now(),
  unique (organization_id, user_id)
);

-- 4. Roles & Permissions (RBAC)
create table if not exists public.roles (
  id bigserial primary key,
  organization_id bigint references public.organizations(id) on delete cascade,
  key text not null,
  name text not null,
  description text not null default ''
);

create table if not exists public.permissions (
  id bigserial primary key,
  key text not null unique,
  scope text not null default 'core',
  description text not null default ''
);

create table if not exists public.role_permissions (
  id bigserial primary key,
  role_id bigint not null references public.roles(id) on delete cascade,
  permission_id bigint not null references public.permissions(id) on delete cascade,
  unique (role_id, permission_id)
);

create table if not exists public.membership_roles (
  id bigserial primary key,
  membership_id bigint not null references public.organization_memberships(id) on delete cascade,
  role_id bigint not null references public.roles(id) on delete cascade,
  unique (membership_id, role_id)
);

-- 5. Append-only Audit Infrastructure
create table if not exists public.audit_logs (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  actor_user_id bigint references public.users(id),
  actor_email text not null,
  action text not null,
  resource_type text not null,
  resource_id text not null,
  correlation_id text not null,
  metadata_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- 6. Transactional Outbox & Background Jobs
create table if not exists public.outbox_events (
  id bigserial primary key,
  event_id text not null unique,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  event_type text not null,
  version text not null default '1.0',
  correlation_id text not null,
  payload_json jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending', 'processing', 'completed', 'failed')),
  attempts integer not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  processed_at timestamptz
);

-- 7. Notification Infrastructure
create table if not exists public.notification_records (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  channel text not null default 'in-app' check (channel in ('in-app', 'email')),
  recipient text not null,
  subject text not null,
  body text not null,
  status text not null default 'queued' check (status in ('queued', 'delivered', 'failed')),
  correlation_id text not null,
  created_at timestamptz not null default now()
);

-- 8. Integration Adapter Execution Records
create table if not exists public.integration_records (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  adapter_key text not null,
  endpoint text not null,
  status text not null default 'configured' check (status in ('configured', 'succeeded', 'failed')),
  attempts integer not null default 0,
  last_outcome text not null default '',
  correlation_id text not null,
  created_at timestamptz not null default now()
);

-- 9. Pluggable Variation Modules & Tenant-Scoped Records
create table if not exists public.tenant_modules (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  module_key text not null,
  enabled boolean not null default true,
  config_json jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  unique (organization_id, module_key)
);

create table if not exists public.tenant_records (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  module_key text not null,
  title text not null,
  status text not null default 'open',
  data_json jsonb not null default '{}'::jsonb,
  created_by_uid text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Indexes for tenant-scoped queries
create index if not exists idx_org_memberships_user on public.organization_memberships(user_id);
create index if not exists idx_org_memberships_org on public.organization_memberships(organization_id);
create index if not exists idx_audit_logs_org on public.audit_logs(organization_id, id desc);
create index if not exists idx_outbox_events_org_status on public.outbox_events(organization_id, status);
create index if not exists idx_tenant_records_org_mod on public.tenant_records(organization_id, module_key);

-- Row-Level Security defense-in-depth (NFR-SEC-003)
alter table public.users enable row level security;
alter table public.organizations enable row level security;
alter table public.organization_memberships enable row level security;
alter table public.roles enable row level security;
alter table public.permissions enable row level security;
alter table public.role_permissions enable row level security;
alter table public.membership_roles enable row level security;
alter table public.audit_logs enable row level security;
alter table public.outbox_events enable row level security;
alter table public.notification_records enable row level security;
alter table public.integration_records enable row level security;
alter table public.tenant_modules enable row level security;
alter table public.tenant_records enable row level security;

-- Helper function for RLS membership check
create or replace function public.is_active_org_member(target_org_id bigint)
returns boolean
language sql
stable
security definer
as $$
  select exists (
    select 1
    from public.organization_memberships m
    join public.users u on u.id = m.user_id
    where m.organization_id = target_org_id
      and u.uid = auth.uid()::text
      and m.status = 'active'
  );
$$;

-- RLS Policies for authenticated direct-client defense-in-depth
drop policy if exists users_self_select on public.users;
create policy users_self_select on public.users
  for select to authenticated using (uid = auth.uid()::text);

drop policy if exists orgs_member_select on public.organizations;
create policy orgs_member_select on public.organizations
  for select to authenticated using (public.is_active_org_member(id));

drop policy if exists tenant_records_member_all on public.tenant_records;
create policy tenant_records_member_all on public.tenant_records
  for all to authenticated
  using (public.is_active_org_member(organization_id))
  with check (public.is_active_org_member(organization_id));

drop policy if exists audit_logs_member_select on public.audit_logs;
create policy audit_logs_member_select on public.audit_logs
  for select to authenticated using (public.is_active_org_member(organization_id));

create table if not exists public.tenant_api_keys (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  name text not null,
  key_prefix text not null,
  key_hash text not null unique,
  permissions_json jsonb not null default '[]'::jsonb,
  created_by_uid text not null,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_tenant_api_keys_org on public.tenant_api_keys(organization_id, id desc);
create index if not exists idx_tenant_api_keys_hash on public.tenant_api_keys(key_hash);

alter table public.tenant_api_keys enable row level security;

drop policy if exists tenant_api_keys_member_select on public.tenant_api_keys;
create policy tenant_api_keys_member_select on public.tenant_api_keys
  for select to authenticated using (public.is_active_org_member(organization_id));
