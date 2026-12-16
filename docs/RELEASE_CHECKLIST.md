# ForgeCore Phase 1 Release Checklist & Scope

## Verified Locally (No External Infrastructure Required)
- **Authentication & Invitation Hijack Prevention**: Registration enforces minimum 10-character passwords (`POST /api/v1/auth/register`), stops auto-confirming emails, blocks unverified access (`403 EMAIL_NOT_VERIFIED`), and only activates `invited` memberships after verified email match (`tests/phase1-verification.test.ts`).
- **Session Revocation & Rate Limits**: `POST /api/v1/auth/logout` invokes `supabase.auth.admin.signOut(..., 'global')` and stores token hashes in `revoked_sessions`; DB lookup errors fail closed with `503 SESSION_VERIFICATION_UNAVAILABLE`. Rate limiter keys strictly on trusted `req.ip` (`trust proxy = 1`) without header spoofing (`tests/api.test.ts`, `tests/phase1-verification.test.ts`).
- **RBAC, Org-Scoped Permissions & Production CORS**: 19 built-in permissions (9 core + 5 LeadFlow + 5 HRFlow) plus org-scoped custom permissions (`POST /api/v1/tenants/permissions`, migration `009`), domain permission enforcement (`leads.*`, `employees.*`, `leave.*`, `attendance.*`), and production/staging CORS lockdown (`src/app-server.ts`).
- **Workflow Transitions & Soft Deletes**: Server-enforced LeadFlow (`new` → `qualified` → `estimate_sent` → `won`/`lost`) and HRFlow (`submitted` → `manager_review` → `approved`/`rejected` → `completed`) state machines (`422 INVALID_TRANSITION`), consistent `deleted_at` filtering, and `RECORD_DELETED` audit/outbox emission (`tests/phase1-verification.test.ts`).
- **Transactional Writes & Worker Processing**: Atomic RPC dispatch/rollback tested via `InMemorySupabase` RPC emulation (`008_transactional_rpcs.sql`), standalone worker cycle (`runWorkerCycle()` in `src/worker.ts`) processing pending `outbox_events`, queued `background_jobs`, and expired `revoked_sessions`/`idempotency_keys` cleanup.
- **OpenAPI 1:1 Parity, UI & Localization**: Single OpenAPI 3.1 contract (`src/core/openapi.ts`) parity-tested 1:1 against every Express route and HTTP method; duplicate `packages/contracts/src/openapi.ts`, unused `module_installations`, and `sms` channel removed; English (`en-US`) and Tamil (`ta-IN`) UI localization wired (`tests/ui/components.test.tsx`).
- **Packages, Boundaries & Dependencies**: Package-vs-app import boundaries verified (`tests/acceptance.test.ts`); `npm run lint`, `npm run build`, `npm test`, `npm run test:ui`, and `npm audit --audit-level=high` pass cleanly.

## Verified in CI / External Infrastructure (Requires Live DB, Chromium, or Docker)
- **Live PostgreSQL 16 (`tests/db.live.test.ts`, skipped locally without `DATABASE_URL`)**: Runs full migrations `001`–`011` up/down, verifies `007` direct `authenticated` SELECT revokes, cross-tenant RLS isolation on `tenant_records`, `audit_logs`, `outbox_events`, `notification_records`, and `organizations`, `audit_logs` immutability triggers, and transactional RPC rollback (`tx_create_tenant_record`).
- **Playwright Browser E2E (`tests/e2e/app.spec.ts`)**: Browser launch requires Playwright Chromium (`npx playwright install chromium` in CI; sandbox container only runs the HTTP API spec test).
- **Backup/Restore & Container Smoke (`.github/workflows/ci.yml`)**: Runs `scripts/db-backup.sh` / `scripts/db-restore.sh` against CI PostgreSQL 16 and builds/smoke-tests the `Dockerfile` (`docker-smoke`).
- **Runtime Dependency**: Both `api` and `worker` require a Supabase project (Cloud or self-hosted GoTrue + PostgREST) configured via `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` ([ADR-002](./decisions/ADR-002-typescript-supabase.md)).

## Explicitly Deferred (Phase 2+)
- Android application & Kotlin native adapters
- Windows / Ubuntu desktop installers (Tauri / AppImage)
- Multi-device offline synchronization & conflict resolution
- OCR, voice transcription, AI structured extraction, and local/cloud AI worker routing
- Creative Studio / ArtCraft integration and multi-PC job pooling
