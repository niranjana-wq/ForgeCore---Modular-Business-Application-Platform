-- 001_forgecore_schema.down.sql
do $$ begin
  if to_regclass('public.tenant_api_keys') is not null then
    drop policy if exists tenant_api_keys_member_select on public.tenant_api_keys;
  end if;
end $$;
drop table if exists public.tenant_api_keys;
drop policy if exists audit_logs_member_select on public.audit_logs;
drop policy if exists tenant_records_member_all on public.tenant_records;
drop policy if exists orgs_member_select on public.organizations;
drop policy if exists users_self_select on public.users;
drop function if exists public.is_active_org_member(bigint) cascade;
drop table if exists public.tenant_records;
drop table if exists public.tenant_modules;
drop table if exists public.integration_records;
drop table if exists public.notification_records;
drop table if exists public.outbox_events;
drop table if exists public.audit_logs;
drop table if exists public.membership_roles;
drop table if exists public.role_permissions;
drop table if exists public.permissions;
drop table if exists public.roles;
drop table if exists public.organization_memberships;
drop table if exists public.organizations;
drop table if exists public.users;
