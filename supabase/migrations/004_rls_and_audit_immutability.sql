-- 004_rls_and_audit_immutability.sql
-- Defense-in-depth Row-Level Security across all tenant-owned tables
-- using both Supabase auth.uid() and request-scoped app.organization_id.

create or replace function public.current_app_org_id()
returns bigint
language sql
stable
as $$
  select nullif(current_setting('app.organization_id', true), '')::bigint;
$$;

create or replace function public.has_tenant_access(target_org_id bigint)
returns boolean
language sql
stable
as $$
  select (
    (public.current_app_org_id() is not null and public.current_app_org_id() = target_org_id)
    or public.is_active_org_member(target_org_id)
  );
$$;

-- Enable RLS on all new tables
alter table public.processed_events enable row level security;
alter table public.background_jobs enable row level security;
alter table public.notification_preferences enable row level security;
alter table public.module_installations enable row level security;
alter table public.idempotency_keys enable row level security;

-- Tenant-scoped policies
drop policy if exists tenant_records_member_all on public.tenant_records;
create policy tenant_records_member_all on public.tenant_records
  for all using (public.has_tenant_access(organization_id))
  with check (public.has_tenant_access(organization_id));

drop policy if exists org_memberships_tenant_select on public.organization_memberships;
create policy org_memberships_tenant_select on public.organization_memberships
  for select using (public.has_tenant_access(organization_id));

drop policy if exists tenant_modules_tenant_all on public.tenant_modules;
create policy tenant_modules_tenant_all on public.tenant_modules
  for all using (public.has_tenant_access(organization_id))
  with check (public.has_tenant_access(organization_id));

drop policy if exists outbox_events_tenant_all on public.outbox_events;
create policy outbox_events_tenant_all on public.outbox_events
  for all using (public.has_tenant_access(organization_id))
  with check (public.has_tenant_access(organization_id));

drop policy if exists notification_records_tenant_all on public.notification_records;
create policy notification_records_tenant_all on public.notification_records
  for all using (public.has_tenant_access(organization_id))
  with check (public.has_tenant_access(organization_id));

drop policy if exists integration_records_tenant_all on public.integration_records;
create policy integration_records_tenant_all on public.integration_records
  for all using (public.has_tenant_access(organization_id))
  with check (public.has_tenant_access(organization_id));

drop policy if exists background_jobs_tenant_all on public.background_jobs;
create policy background_jobs_tenant_all on public.background_jobs
  for all using (public.has_tenant_access(organization_id))
  with check (public.has_tenant_access(organization_id));

drop policy if exists processed_events_tenant_all on public.processed_events;
create policy processed_events_tenant_all on public.processed_events
  for all using (public.has_tenant_access(organization_id))
  with check (public.has_tenant_access(organization_id));

drop policy if exists module_installations_tenant_all on public.module_installations;
create policy module_installations_tenant_all on public.module_installations
  for all using (public.has_tenant_access(organization_id))
  with check (public.has_tenant_access(organization_id));

drop policy if exists notification_preferences_tenant_all on public.notification_preferences;
create policy notification_preferences_tenant_all on public.notification_preferences
  for all using (public.has_tenant_access(organization_id))
  with check (public.has_tenant_access(organization_id));

drop policy if exists idempotency_keys_tenant_all on public.idempotency_keys;
create policy idempotency_keys_tenant_all on public.idempotency_keys
  for all using (public.has_tenant_access(organization_id))
  with check (public.has_tenant_access(organization_id));

-- Append-only audit log immutability trigger
create or replace function public.prevent_audit_log_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'audit_logs is append-only; % is not permitted', tg_op;
end;
$$;

drop trigger if exists trg_audit_logs_immutable on public.audit_logs;
create trigger trg_audit_logs_immutable
  before update or delete on public.audit_logs
  for each row execute function public.prevent_audit_log_mutation();
