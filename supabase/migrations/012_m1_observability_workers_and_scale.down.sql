-- 012_m1_observability_workers_and_scale.down.sql

drop function if exists public.tx_consume_rate_limit(text, integer, integer);
drop function if exists public.tx_upsert_worker_heartbeat(text, text, integer, text, integer, integer, jsonb, integer, integer, integer, integer);
drop function if exists public.tx_heartbeat_background_job(uuid, text, integer);
drop function if exists public.tx_claim_outbox_events(text, integer, integer, bigint);
drop function if exists public.tx_claim_background_jobs(text, integer, integer, bigint);

drop table if exists public.rate_limit_buckets;
drop table if exists public.worker_nodes;

drop index if exists public.idx_background_jobs_queue_claim;
drop index if exists public.idx_outbox_events_queue_claim;
drop index if exists public.idx_notification_records_org_id_desc;
drop index if exists public.idx_audit_logs_org_id_desc;
drop index if exists public.idx_tenant_records_org_active_id_desc;

drop index if exists public.idx_audit_logs_org_trace;
drop index if exists public.idx_notification_records_org_trace;
drop index if exists public.idx_background_jobs_org_trace;
drop index if exists public.idx_outbox_events_org_trace;

alter table public.audit_logs
  drop column if exists traceparent,
  drop column if exists trace_id;

alter table public.notification_records
  drop column if exists traceparent,
  drop column if exists trace_id;

alter table public.background_jobs
  drop column if exists traceparent,
  drop column if exists trace_id;

alter table public.outbox_events
  drop column if exists traceparent,
  drop column if exists trace_id;
