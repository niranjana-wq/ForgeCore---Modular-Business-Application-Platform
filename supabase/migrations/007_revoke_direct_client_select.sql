-- 007_revoke_direct_client_select.sql
-- Closes remaining direct PostgREST SELECT reads for anon/authenticated roles so all
-- tenant data, audit logs, API key metadata, module configs, and notifications must
-- pass through Express API RBAC (/api/v1/*) via SUPABASE_SERVICE_ROLE_KEY.

drop policy if exists tenant_api_keys_member_select on public.tenant_api_keys;
drop policy if exists audit_logs_member_select on public.audit_logs;
drop policy if exists tenant_records_member_select on public.tenant_records;
drop policy if exists tenant_modules_member_select on public.tenant_modules;
drop policy if exists notification_records_member_select on public.notification_records;

revoke all on table public.tenant_api_keys from anon, authenticated;
revoke all on table public.audit_logs from anon, authenticated;
revoke all on table public.tenant_records from anon, authenticated;
revoke all on table public.tenant_modules from anon, authenticated;
revoke all on table public.notification_records from anon, authenticated;
