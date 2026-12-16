-- 010_constraints_indexes_cleanup.down.sql
-- Revert constraints, composite indexes, and audit_logs FK cascade behavior.

alter table public.audit_logs
  drop constraint if exists audit_logs_organization_id_fkey;

alter table public.audit_logs
  add constraint audit_logs_organization_id_fkey
  foreign key (organization_id) references public.organizations(id) on delete cascade;

drop index if exists public.idx_integration_records_org_created;
drop index if exists public.idx_notification_records_org_created;
drop index if exists public.users_email_lower_uidx;
drop index if exists public.roles_global_key_uidx;
drop index if exists public.roles_org_id_key_uidx;
