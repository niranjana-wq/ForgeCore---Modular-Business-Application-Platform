-- Down migration for 008_transactional_rpcs.sql
drop function if exists public.tx_import_tenant_data(bigint, bigint, text, text, text, text, integer, jsonb, jsonb);
drop function if exists public.tx_invite_member(bigint, text, text, bigint, integer, bigint, text, text, text);
drop function if exists public.tx_create_organization_with_defaults(text, text, text, jsonb, bigint, text, text, text, text, jsonb);
drop function if exists public.tx_delete_tenant_record(bigint, bigint, bigint, text, text, text);
drop function if exists public.tx_update_tenant_record(bigint, bigint, text, text, boolean, jsonb, bigint, text, text, jsonb, jsonb);
drop function if exists public.tx_create_tenant_record(bigint, text, text, text, jsonb, text, bigint, text, text, text, jsonb, jsonb);
