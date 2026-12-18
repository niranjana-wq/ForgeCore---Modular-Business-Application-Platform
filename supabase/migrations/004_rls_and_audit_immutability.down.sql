-- 004_rls_and_audit_immutability.down.sql
drop trigger if exists trg_audit_logs_immutable on public.audit_logs;
drop function if exists public.prevent_audit_log_mutation();
drop policy if exists revoked_sessions_self_select on public.revoked_sessions;
drop policy if exists idempotency_keys_tenant_all on public.idempotency_keys;
drop policy if exists notification_preferences_tenant_all on public.notification_preferences;
drop policy if exists module_installations_tenant_all on public.module_installations;
drop policy if exists processed_events_tenant_all on public.processed_events;
drop policy if exists background_jobs_tenant_all on public.background_jobs;
drop policy if exists org_memberships_tenant_select on public.organization_memberships;
drop function if exists public.has_tenant_access(bigint) cascade;
drop function if exists public.current_app_org_id() cascade;
