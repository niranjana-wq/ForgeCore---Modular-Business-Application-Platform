-- 017_tighten_org_memberships_rls_forward.sql
-- Safe, idempotent forward migration ensuring existing databases that already
-- recorded an earlier revision of 004_rls_and_audit_immutability.sql in
-- public.schema_migrations receive the tightened org_memberships_tenant_select
-- RLS policy scoped to both has_tenant_access(organization_id) and auth.uid().
-- Safe to run on both fresh databases and existing databases; preserves strict
-- user-level membership isolation on re-execution.

alter table public.organization_memberships enable row level security;

drop policy if exists org_memberships_tenant_select on public.organization_memberships;
create policy org_memberships_tenant_select on public.organization_memberships
  for select to authenticated
  using (
    public.has_tenant_access(organization_id)
    and exists (
      select 1
      from public.users u
      where u.id = user_id
        and u.uid = auth.uid()::text
    )
  );
