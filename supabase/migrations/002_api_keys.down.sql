-- 002_api_keys.down.sql
drop policy if exists tenant_api_keys_member_select on public.tenant_api_keys;
drop table if exists public.tenant_api_keys;
