# ADR-002: TypeScript Full-Stack Runtime & Supabase Dependency

- **Status**: Accepted
- **Date**: 2026-12-16
- **Context**: ForgeCore originally explored self-hosting on plain PostgreSQL alongside Supabase. In practice, authentication, user email verification, session revocation (`supabase.auth.admin.signOut`), Row-Level Security enforcement, and transactional RPC execution (`supabase.rpc(...)`) across the Express API (`server.ts`, `src/core/*`) and background worker (`src/worker.ts`) are implemented directly via `@supabase/supabase-js`.
- **Decision**: Standardize Phase 1 and Phase 2 M1–M5 on TypeScript across the full stack (Express 5 + React 19 + Vite) backed by **Supabase** (either Supabase Cloud or a self-hosted Supabase stack providing GoTrue Auth + PostgREST + PostgreSQL). Plain PostgreSQL alone (such as the standalone `postgres` container in `docker-compose.yml`) is used for applying SQL migrations (`001`–`016`), running live RLS verification (`tests/db.live.test.ts`), and practicing `pg_dump`/`pg_restore` drills, but is **not** sufficient on its own to run `api` or `worker` without `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`.
- **Consequences**:
  - Rapid, consistent authentication, JWT verification, email confirmation enforcement, and atomic PostgreSQL RPC execution without writing a custom OAuth/JWT/session server.
  - All production and local full-stack runs require valid Supabase credentials (`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`).
  - Moving off Supabase in a future phase would require replacing `@supabase/supabase-js` queries and `supabase.auth.*` calls with a `pg` connection pool plus a standalone identity/JWT provider.
