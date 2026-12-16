-- Milestone M3: Multimodal AI Capture & Human Review Queue

create table if not exists public.ai_review_items (
  id bigserial primary key,
  organization_id bigint not null references public.organizations(id) on delete cascade,
  source_type text not null check (source_type in ('ocr_image', 'ocr_document', 'voice_audio', 'text_note')),
  target_module_key text not null,
  source_filename text,
  source_mime_type text,
  raw_transcript text not null default '',
  extracted_title text not null,
  extracted_status text not null,
  extracted_data_json jsonb not null default '{}'::jsonb,
  confidence real not null default 0.0,
  model_used text not null,
  status text not null default 'pending_review' check (status in ('pending_review', 'approved', 'rejected')),
  approved_record_id bigint references public.tenant_records(id) on delete set null,
  reviewed_by_uid text,
  reviewed_at timestamptz,
  review_note text,
  correlation_id text not null,
  created_by_uid text not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_ai_review_items_org_status_created
  on public.ai_review_items (organization_id, status, created_at desc);

alter table public.ai_review_items enable row level security;
revoke all on table public.ai_review_items from anon, authenticated;
