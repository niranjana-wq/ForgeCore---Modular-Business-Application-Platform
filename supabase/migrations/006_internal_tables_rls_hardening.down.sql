-- Down migration for 006_internal_tables_rls_hardening.sql
grant select, insert, update, delete on table public.integration_records to authenticated;
grant select, insert, update, delete on table public.outbox_events to authenticated;
grant select, insert, update, delete on table public.background_jobs to authenticated;
grant select, insert, update, delete on table public.processed_events to authenticated;
grant select, insert, update, delete on table public.idempotency_keys to authenticated;
grant select, insert, update, delete on table public.module_installations to authenticated;
grant select, insert, update, delete on table public.notification_preferences to authenticated;
grant select, insert, update, delete on table public.tenant_records to authenticated;
grant select, insert, update, delete on table public.tenant_modules to authenticated;
grant select, insert, update, delete on table public.notification_records to authenticated;

drop policy if exists tenant_records_member_select on public.tenant_records;
create policy tenant_records_member_all on public.tenant_records
  for all to authenticated
  using (public.has_tenant_access(organization_id))
  with check (public.has_tenant_access(organization_id));
