-- 011_drop_unused_module_installations_and_sms.down.sql
-- Restore module_installations table and 'sms' channel option if rolled back.

alter table public.notification_records
  drop constraint if exists notification_records_channel_check;
alter table public.notification_records
  add constraint notification_records_channel_check
  check (channel in ('in-app', 'email', 'sms'));

alter table public.notification_preferences
  drop constraint if exists notification_preferences_channel_check;
alter table public.notification_preferences
  add constraint notification_preferences_channel_check
  check (channel in ('in-app', 'email', 'sms'));

create table if not exists public.module_installations (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  module_id text not null,
  version text not null default '1.0.0',
  state text not null default 'installed'
    check (state in ('installed', 'enabled', 'disabled', 'uninstalled')),
  manifest_json jsonb not null default '{}'::jsonb,
  data_preserved boolean not null default true,
  updated_at timestamptz not null default now(),
  unique (organization_id, module_id)
);

alter table public.module_installations enable row level security;
revoke all on table public.module_installations from anon, authenticated;
