-- 011_drop_unused_module_installations_and_sms.sql
-- Drop unused module_installations table and remove unsupported 'sms' channel from notification constraints.

drop policy if exists module_installations_tenant_all on public.module_installations;
drop table if exists public.module_installations;

delete from public.notification_records where channel = 'sms';
delete from public.notification_preferences where channel = 'sms';

alter table public.notification_records
  drop constraint if exists notification_records_channel_check;
alter table public.notification_records
  add constraint notification_records_channel_check
  check (channel in ('in-app', 'email'));

alter table public.notification_preferences
  drop constraint if exists notification_preferences_channel_check;
alter table public.notification_preferences
  add constraint notification_preferences_channel_check
  check (channel in ('in-app', 'email'));
