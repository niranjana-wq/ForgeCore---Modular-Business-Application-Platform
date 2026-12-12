-- 003_lifecycle_jobs_and_dlq.down.sql
-- Rollback for 003_lifecycle_jobs_and_dlq.sql

drop table if exists public.revoked_sessions;
drop table if exists public.idempotency_keys;
drop table if exists public.module_installations;
drop table if exists public.notification_preferences;
drop table if exists public.background_jobs;
drop table if exists public.processed_events;

alter table public.integration_records drop column if exists credentials_encrypted;
alter table public.outbox_events drop column if exists max_attempts;
alter table public.outbox_events drop column if exists next_attempt_at;
alter table public.tenant_records drop column if exists deleted_at;
