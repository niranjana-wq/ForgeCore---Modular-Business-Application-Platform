-- Rollback Milestone M3: Multimodal AI Capture & Review Queue

drop index if exists public.idx_ai_review_items_org_status_created;
drop table if exists public.ai_review_items cascade;
