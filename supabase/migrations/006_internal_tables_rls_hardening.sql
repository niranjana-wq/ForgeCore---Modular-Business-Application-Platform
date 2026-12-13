-- 006_internal_tables_rls_hardening.sql
-- Prevents direct Supabase PostgREST client calls from bypassing Express RBAC
-- or exfiltrating encrypted integration credentials/outbox/job/idempotency state.
-- Backend Express API and worker use SUPABASE_SERVICE_ROLE_KEY (bypasses RLS).

-- 1. Lock down internal backend-only queue, dedup, job, preference, and credential tables
drop policy if exists integration_records_tenant_all on public.integration_records;
drop policy if exists outbox_events_tenant_all on public.outbox_events;
drop policy if exists background_jobs_tenant_all on public.background_jobs;
drop policy if exists processed_events_tenant_all on public.processed_events;
drop policy if exists idempotency_keys_tenant_all on public.idempotency_keys;
drop policy if exists module_installations_tenant_all on public.module_installations;
drop policy if exists notification_preferences_tenant_all on public.notification_preferences;

revoke all on table public.integration_records from anon, authenticated;
revoke all on table public.outbox_events from anon, authenticated;
revoke all on table public.background_jobs from anon, authenticated;
revoke all on table public.processed_events from anon, authenticated;
revoke all on table public.idempotency_keys from anon, authenticated;
revoke all on table public.module_installations from anon, authenticated;
revoke all on table public.notification_preferences from anon, authenticated;

-- 2. Restrict direct PostgREST access on tenant_records, tenant_modules, notification_records, audit_logs to read-only for active org members
drop policy if exists tenant_records_member_all on public.tenant_records;
drop policy if exists tenant_records_member_select on public.tenant_records;
create policy tenant_records_member_select on public.tenant_records
  for select to authenticated using (public.has_tenant_access(organization_id));
revoke insert, update, delete on table public.tenant_records from anon, authenticated;

drop policy if exists tenant_modules_tenant_all on public.tenant_modules;
drop policy if exists tenant_modules_member_select on public.tenant_modules;
create policy tenant_modules_member_select on public.tenant_modules
  for select to authenticated using (public.has_tenant_access(organization_id));
revoke insert, update, delete on table public.tenant_modules from anon, authenticated;

drop policy if exists notification_records_tenant_all on public.notification_records;
drop policy if exists notification_records_member_select on public.notification_records;
create policy notification_records_member_select on public.notification_records
  for select to authenticated using (public.has_tenant_access(organization_id));
revoke insert, update, delete on table public.notification_records from anon, authenticated;

revoke insert, update, delete on table public.audit_logs from anon, authenticated;
