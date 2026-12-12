-- Optional incremental migration for Scoped Tenant API Keys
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
