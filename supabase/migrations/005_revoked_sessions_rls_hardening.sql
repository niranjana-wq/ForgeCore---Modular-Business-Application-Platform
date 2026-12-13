-- 005_revoked_sessions_rls_hardening.sql
-- Re-enforces strict RLS on public.revoked_sessions and blocks all direct anon/authenticated writes
-- (server-side service_role only writes/revokes session hashes).

alter table if exists public.revoked_sessions enable row level security;

revoke all on table public.revoked_sessions from anon;
revoke insert, update, delete on table public.revoked_sessions from authenticated;
grant select on table public.revoked_sessions to authenticated;

drop policy if exists revoked_sessions_self_select on public.revoked_sessions;
create policy revoked_sessions_self_select on public.revoked_sessions
  for select to authenticated using (user_uid = auth.uid()::text);
