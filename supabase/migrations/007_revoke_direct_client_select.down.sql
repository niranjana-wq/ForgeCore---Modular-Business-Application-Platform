-- Down migration for 007_revoke_direct_client_select.sql
grant select on table public.tenant_api_keys to authenticated;
grant select on table public.audit_logs to authenticated;
grant select on table public.tenant_records to authenticated;
grant select on table public.tenant_modules to authenticated;
grant select on table public.notification_records to authenticated;

drop policy if exists tenant_api_keys_member_select on public.tenant_api_keys;
create policy tenant_api_keys_member_select on public.tenant_api_keys
  for select to authenticated using (public.is_active_org_member(organization_id));

drop policy if exists audit_logs_member_select on public.audit_logs;
create policy audit_logs_member_select on public.audit_logs
  for select to authenticated using (public.is_active_org_member(organization_id));

drop policy if exists tenant_records_member_select on public.tenant_records;
create policy tenant_records_member_select on public.tenant_records
  for select to authenticated using (public.has_tenant_access(organization_id));

drop policy if exists tenant_modules_member_select on public.tenant_modules;
create policy tenant_modules_member_select on public.tenant_modules
  for select to authenticated using (public.has_tenant_access(organization_id));

drop policy if exists notification_records_member_select on public.notification_records;
create policy notification_records_member_select on public.notification_records
  for select to authenticated using (public.has_tenant_access(organization_id));
