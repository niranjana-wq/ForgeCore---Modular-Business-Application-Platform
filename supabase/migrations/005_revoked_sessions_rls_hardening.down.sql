-- Down migration for 005_revoked_sessions_rls_hardening.sql
drop policy if exists revoked_sessions_self_select on public.revoked_sessions;
grant select, insert, update, delete on table public.revoked_sessions to authenticated;
