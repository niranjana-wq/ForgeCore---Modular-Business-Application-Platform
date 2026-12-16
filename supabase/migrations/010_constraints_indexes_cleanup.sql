-- 010_constraints_indexes_cleanup.sql
-- Add unique constraints on role keys & case-insensitive user emails, composite query indexes,
-- and change audit_logs.organization_id FK to ON DELETE RESTRICT to align with trg_audit_logs_immutable.

-- 1. Deduplicate any legacy duplicate (organization_id, key) rows in roles before indexing
delete from public.roles r
using (
  select id,
         row_number() over (partition by organization_id, key order by id asc) as rn
    from public.roles
   where organization_id is not null
) dup
where r.id = dup.id
  and dup.rn > 1;

create unique index if not exists roles_org_id_key_uidx
  on public.roles (organization_id, key)
  where organization_id is not null;

create unique index if not exists roles_global_key_uidx
  on public.roles (key)
  where organization_id is null;

-- 2. Case-insensitive unique email index on users
create unique index if not exists users_email_lower_uidx
  on public.users (lower(email));

-- 3. Composite tenant-scoped indexes for notifications and integrations
create index if not exists idx_notification_records_org_created
  on public.notification_records (organization_id, created_at desc);

create index if not exists idx_integration_records_org_created
  on public.integration_records (organization_id, created_at desc);

-- 4. Resolve FK conflict with trg_audit_logs_immutable: prevent org cascade-delete from failing mid-cascade
alter table public.audit_logs
  drop constraint if exists audit_logs_organization_id_fkey;

alter table public.audit_logs
  add constraint audit_logs_organization_id_fkey
  foreign key (organization_id) references public.organizations(id) on delete restrict;
