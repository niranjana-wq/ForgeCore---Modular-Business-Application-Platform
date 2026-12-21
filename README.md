# ForgeCore — Modular Business Application Platform

> **One reusable, secure, multi-tenant business operating foundation—built so organizations only enable the workflows they need, and independent domain apps can scale without modifying the core.**

ForgeCore is an industry-neutral, multi-tenant business platform engineered with **TypeScript, React 19, Express 5, and Supabase (PostgreSQL 16 + GoTrue Auth + PostgREST)**. Instead of rebuilding authentication, multi-tenancy, permissions, audit trails, outbox event delivery, offline sync, AI extraction review, and notifications for every new business product, ForgeCore provides a hardened **Modular Monolith** core alongside three independent domain applications (**LeadFlow**, **HRFlow**, and **ArtCraft**) that plug into strict platform contracts.

---

## Project Vision

Most small and mid-sized businesses rely on disconnected tools—paper registers, spreadsheets, chat threads, and single-purpose SaaS apps—for CRM, operations, HR, creative production, and approvals. ForgeCore solves this with a single unified architecture:

- **Industry-Neutral Core:** Organizations, memberships, RBAC, module registries, configurable record schemas, audit logs, background jobs, notifications, webhooks, offline sync, device pairing, and AI review queues live in a clean core that makes zero industry assumptions.
- **Independent Domain Modules ("Variations"):** Industry workflows (CRM pipelines, HR leave approvals, and creative studio proofing) define declarative manifests, permissions, and state transitions in `apps/*` without altering core tables or auth logic.
- **Supabase-Backed Multi-Tenant Architecture:** Uses Supabase Auth (`supabase.auth`) for verified user identity and PostgREST / transactional PostgreSQL RPCs (`supabase.rpc`) with Row-Level Security (RLS) defense-in-depth. Can target Supabase Cloud or a self-hosted Supabase stack (plain PostgreSQL alone does not run the API/worker; see [ADR-002](./docs/decisions/ADR-002-typescript-supabase.md)).
- **Web/PWA-First with Incremental Native Expansion:** API-first contracts (`/api/v1/*` + OpenAPI 3.1), IndexedDB offline queuing, multi-device pairing, and routed cloud/local workers prepare the same core for future native Android and desktop clients.

---

## Key Capabilities

### Phase 1 — Core Foundation & Web/API (`001`–`011`)
- **Multi-Tenancy & Organization Governance:** Strict tenant isolation via authenticated membership checks, explicit `X-Organization-Id` context scoping, and PostgreSQL RLS policies. Direct `authenticated` PostgREST table reads on sensitive tenant tables (`tenant_api_keys`, `audit_logs`, `tenant_records`, `tenant_modules`, `notification_records`) are revoked (migration `007`). `org_memberships_tenant_select` (migration `004`, enforced for existing databases by forward migration `017`) scopes reads to both `has_tenant_access(organization_id)` and the authenticated caller's `auth.uid()`.
- **Atomic Transactional RPCs:** Organization creation, record writes, and imports run through PostgreSQL RPC functions (migration `008`) so data, audit logs, and outbox events commit or roll back together.
- **Authentication, RBAC & Session Security:** Minimum **10-character** passwords, email verification before `/api/v1/me` or claiming pending `invited` memberships (`403 EMAIL_NOT_VERIFIED`), dual auth (Supabase JWT + SHA-256 hashed scoped API keys `fc_...`), server-side `revoked_sessions` with fail-closed `503` checks, last-owner protection, and **19 built-in permissions** in Phase 1 (9 core + 5 LeadFlow + 5 HRFlow) plus org-scoped custom permissions (migration `009`).
- **Domain Applications:**
  - **Core Records (`core.records`):** Baseline tenant-scoped records with customizable metadata.
  - **LeadFlow (`variation.leadflow`):** HVAC & plumbing sales pipeline (`new` → `qualified` → `estimate_sent` → `won` / `lost`, `422 INVALID_TRANSITION`), 5 `leads.*` permissions, and interactive Kanban board.
  - **HRFlow (`variation.hrflow`):** Employee directory and leave approvals (`submitted` → `manager_review` → `approved` / `rejected` → `completed`), 5 `employees.*` / `leave.*` / `attendance.*` permissions.
- **Reliability, Email & Security:** Transactional `outbox_events` + `processed_events` deduplication, durable `background_jobs` worker (`src/worker.ts`), idempotency keys, in-app + Resend HTTPS + Gmail/custom SMTP email delivery, recipient opt-out preferences, SSRF-hardened HMAC-SHA256 webhooks, AES-256-GCM integration secret encryption, append-only `audit_logs` immutability triggers (`ON DELETE RESTRICT`), production CORS lockdown, English (`en`) / Tamil (`ta`) UI localization, health probes, and single OpenAPI 3.1 contract (`src/core/openapi.ts`).

### Phase 2 — Web/PWA, Sync, AI Capture, Worker Routing & ArtCraft (`012`–`016`)
- **M1 — Observability, Worker Scale & Distributed Rate Limits (`012`):** `trace_id` / `traceparent` propagation across outbox, jobs, notifications, and audit logs; optional unauthenticated OTLP/HTTP JSON trace exporter; keyset cursor pagination; `worker_nodes` heartbeat registry; `rate_limit_buckets` RPC (`tx_consume_rate_limit`); and atomic `FOR UPDATE SKIP LOCKED` job/outbox claiming.
- **M2 — Offline Storage, Sync, Device Pairing & Installable Web PWA (`013`):** IndexedDB offline snapshots and mutation queue (`src/lib/offline-store.ts`), reconnect delta sync, optimistic locking (`version`, `VERSION_CONFLICT`), conflict resolution queue (`sync_conflicts`), multi-device pairing & revocation (`paired_devices`), and installable web PWA manifest, icons, and service worker (`vite-plugin-pwa`).
- **M3 — Multimodal AI Capture & Human Review (`014`):** Gemini-backed OCR image/PDF, voice audio, and text note extraction pipeline (`src/core/ai-extractor.ts`, `src/core/ai-routes.ts`) feeding an explicit human approval queue (`ai_review_items`) before creating tenant records.
- **M4 — Local/Cloud Worker Routing & Crash Recovery (`015`):** `execution_target` (`any` / `cloud` / `local`), `target_device_id`, `required_capabilities`, worker mode/device heartbeat tracking, bounded retries, and stale-lease crash recovery.
- **M5 — ArtCraft Creative Studio (`016`):** Standalone `apps/artcraft` module (`variation.artcraft`), 4 `artcraft.*` permissions (**23 built-in permissions total** with Phase 1's 19), starter workspace defaults, and responsive Studio Board UI.

---

## Architecture & Workspace Layout

ForgeCore follows a **Modular Monolith** architecture ([ADR-001](./docs/decisions/ADR-001-architecture.md), [ADR-003](./docs/decisions/ADR-003-apps-source-of-truth.md)). The live runtime lives in `server.ts`, `src/`, and `apps/*`, while root `packages/*` remain decoupled architectural contract libraries verified by `tests/acceptance.test.ts`:

```text
.
├── server.ts                         # Express 5 API + Vite SPA/PWA dev/prod entry point (port 3000)
├── src/
│   ├── app-server.ts                 # Express app factory, security middleware, CORS, routes
│   ├── worker.ts                     # Standalone cloud/local outbox, job & cleanup worker
│   ├── core/                         # Core tenancy, RBAC, audit, outbox, sync/devices, AI, email, OpenAPI
│   ├── apps/variations/registry.ts   # Declarative module catalog & quota resolution
│   ├── components/ & views/          # React 19 UI screens, Sync & Devices, AI Review, Pipeline, HR & ArtCraft
│   ├── lib/                          # i18n (En/Ta), offline IndexedDB store, PWA controls, Supabase clients
│   └── packages/                     # Runtime Client SDK, App Shell & Design System UI primitives
├── apps/                             # Domain variation manifests, permissions & state-transition rules
│   ├── leadflow/                     # LeadFlow CRM variation package (5 permissions + stage rules)
│   ├── hrflow/                       # HRFlow HR & leave approval package (5 permissions + status rules)
│   └── artcraft/                     # ArtCraft Creative Studio variation package (4 permissions + stage rules)
├── packages/                         # Decoupled contract & reference libraries enforced by tests/acceptance.test.ts
├── supabase/migrations/              # Ordered SQL up & down migrations (001 through 017)
├── scripts/                          # Migration runner, DB seeder & Linux/Windows PG16-safe backup/restore tools
└── tests/                            # Unit, boundary, API, M1–M5, live Postgres 16, UI & Playwright E2E suites
```

---

## Database Schema & Migrations (`001`–`017`)

Migrations live in `supabase/migrations/` with matching `.down.sql` rollback scripts (tracked in `public.schema_migrations` by both `scripts/db-migrate.ts` and `scripts/docker-init-db.sh`):

| Migration | Scope |
|---|---|
| `001_forgecore_schema.sql` | Core `users`, `organizations`, `organization_memberships`, `roles`, `permissions`, `role_permissions`, `membership_roles`, `audit_logs`, `outbox_events`, `notification_records`, `integration_records`, `tenant_modules`, `tenant_records`, `tenant_api_keys` |
| `002_api_keys.sql` | Idempotent `tenant_api_keys` indexes & RLS policy alignment |
| `003_lifecycle_jobs_and_dlq.sql` | `revoked` memberships, soft deletes (`deleted_at`), outbox DLQ scheduling, `processed_events`, `background_jobs`, `notification_preferences`, encrypted credentials on `integration_records`, `idempotency_keys`, `revoked_sessions` |
| `004_rls_and_audit_immutability.sql` | Tenant RLS policies (`org_memberships_tenant_select` scoped to both `has_tenant_access()` and caller `auth.uid()`) + append-only trigger on `audit_logs` |
| `005_revoked_sessions_rls_hardening.sql` | Tightened RLS policies on `revoked_sessions` |
| `006_internal_tables_rls_hardening.sql` | RLS hardening across internal platform, outbox, job, and idempotency tables |
| `007_revoke_direct_client_select.sql` | Revokes direct `authenticated` SELECT on `tenant_api_keys`, `audit_logs`, `tenant_records`, `tenant_modules`, `notification_records` |
| `008_transactional_rpcs.sql` | Atomic PostgreSQL `rpc()` functions for org creation, record create/update/delete, import, and invites |
| `009_org_scoped_permissions.sql` | Nullable `organization_id` on `permissions` with partial unique indexes so custom permissions stay tenant-isolated |
| `010_constraints_indexes_cleanup.sql` | Role uniqueness indexes, case-insensitive user email index, notification/integration composite indexes, `ON DELETE RESTRICT` on `audit_logs` |
| `011_drop_unused_module_installations_and_sms.sql` | Drops unused `module_installations` table and restricts notification channel CHECK constraints to `('in-app', 'email')` |
| `012_m1_observability_workers_and_scale.sql` | Trace context columns, keyset pagination indexes, `worker_nodes`, `rate_limit_buckets`, `SKIP LOCKED` claiming and rate-limit RPCs |
| `013_m2_devices_sync_and_conflicts.sql` | Optimistic `version` on `tenant_records`, updated `tx_update_tenant_record`, `paired_devices`, and `sync_conflicts` |
| `014_m3_ai_extraction_and_review.sql` | `ai_review_items` table with RLS lockdown for human-reviewed OCR/voice/text extractions |
| `015_m4_worker_routing.sql` | `execution_target`, `target_device_id`, `required_capabilities` on `background_jobs`, `worker_mode`/`device_id` on `worker_nodes`, routed claiming RPCs |
| `016_m5_artcraft_profile.sql` | `artcraft.*` permissions, `variation.artcraft` module backfill, and ArtCraft org provisioning defaults |
| `017_tighten_org_memberships_rls_forward.sql` | Safe, idempotent forward migration applying the tightened `auth.uid()`-scoped `org_memberships_tenant_select` RLS policy to existing databases |

---

## Getting Started

### 1. Prerequisites
- **Node.js 22+** and **npm 10+**
- A **Supabase** project (Cloud or self-hosted Supabase GoTrue + PostgREST) — required for API/worker runtime
- Optional: **Docker** + **PostgreSQL 16** (matching `pg_dump`/`pg_restore` 16 client tools) for local migration/RLS/backup verification and Mailpit SMTP trapping

### 2. Install Dependencies
```bash
npm install
```

### 3. Configure Environment Variables
```bash
cp .env.example .env
```

*(Avoid leaving enum variables such as `WORKER_MODE` or `RATE_LIMIT_STORE` as empty strings in `.env`; set them explicitly or comment them out.)*

| Variable | Required | Default / Notes |
|---|---|---|
| `NODE_ENV` | Yes | `development`, `test`, `staging`, or `production` |
| `PORT` / `HOST` | No | `3000` / `0.0.0.0` |
| `CORS_ALLOWED_ORIGINS` | Prod | Comma-separated allowed frontend origins (empty/wildcard locked down in `production`/`staging`) |
| `SUPABASE_URL` | Yes | Supabase project URL |
| `SUPABASE_ANON_KEY` | Yes | Supabase public anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Supabase service role key (server-side only; never exposed to client) |
| `DATABASE_URL` | CLI/Tests | Direct PostgreSQL 16 URI for `db:migrate`, `db:seed`, backup/restore, and `tests/db.live.test.ts` |
| `FORGECORE_WEBHOOK_SECRET` | Prod | 32+ char hex secret for HMAC-SHA256 webhook signing |
| `FORGECORE_ENCRYPTION_KEY` | Prod | 32+ char secret for AES-256-GCM integration credential encryption |
| `RESEND_API_KEY` / `EMAIL_FROM` | Optional | Resend API email dispatch (default sender: `ForgeCore <onboarding@resend.dev>`) |
| `GMAIL_USER` / `GMAIL_APP_PASSWORD` | Optional | Gmail SMTP (`smtp.gmail.com:465`); takes precedence over Resend if set |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` | Optional | Custom SMTP transport override |
| `WORKER_ID` / `WORKER_POLL_INTERVAL_MS` / `WORKER_LEASE_SECONDS` / `WORKER_MAX_ATTEMPTS` / `WORKER_STALE_AFTER_SECONDS` | Optional | Worker identity, polling (`5000`), lease (`30`), retry (`5`), and stale threshold (`90`) |
| `WORKER_MODE` / `WORKER_DEVICE_ID` / `WORKER_CAPABILITIES` | Optional | `cloud` (or `local`), paired device ID for local workers, comma-separated capabilities (default: `outbox,jobs`) |
| `ENABLE_IN_PROCESS_OUTBOX_SWEEP` | Optional | Default `true` (set `false` when running dedicated workers) |
| `RATE_LIMIT_STORE` | Optional | Default `auto` (`database` via RPC when Supabase configured with memory fallback; `memory`; `database`) |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_SERVICE_NAME` | Optional | Optional unauthenticated OTLP/HTTP JSON endpoint (empty by default); service name defaults to `forgecore-platform` |
| `GEMINI_API_KEY` | Optional | Required only for live M3 AI OCR/PDF/voice extraction endpoints |

### 4. Apply Database Migrations & Seed
```bash
npm run db:migrate   # Applies 001..017 in order and records public.schema_migrations
npm run db:seed      # Seeds all 23 built-in permissions (19 Phase-1 + 4 ArtCraft) + sample orgs
npm run db:rollback  # Optional: rolls back latest applied migration
```

### 5. Run the Platform
```bash
# Terminal 1: API + React Frontend / PWA (http://localhost:3000)
npm run dev

# Terminal 2 (optional): Background Outbox & Job Worker
npm run worker
```

### 6. Run with Docker Compose
`docker-compose.yml` starts PostgreSQL 16 (auto-migrated via `001`–`017`), Mailpit SMTP trap (`http://localhost:8025`), API server, and background worker. Ensure `.env` contains valid `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`:
```bash
docker compose up --build
```

---

## Verification, Testing & CI/CD

### Available Scripts
| Command | Purpose |
|---|---|
| `npm test` | Node test runner (65 tests covering boundaries, security, tenancy, RBAC, M1–M5, OpenAPI parity, email, outbox, and live Postgres 16 RLS when `DATABASE_URL` is set) |
| `npm run test:ui` | Vitest + React Testing Library component, i18n & modal verification |
| `npm run test:e2e` | Playwright browser E2E tests (Phase 1 + Phase 2 offline sync, pairing, AI review & ArtCraft mobile layout) |
| `npm run build` | TypeScript typecheck (`tsc --noEmit`) + Vite production/PWA bundle |
| `npm run lint` | ESLint across client, server, packages, and tests |
| `npm run test:all` | Runs backend tests, UI tests, typecheck/build, and lint sequentially |

### GitHub Actions Pipeline (`.github/workflows/ci.yml`)
1. **`secret-and-dependency-scan`**: Verifies `.env` is untracked, scans for leaked secrets, and runs `npm ci` + `npm audit --audit-level=high`.
2. **`validate-and-live-db`**: Runs PostgreSQL 16 (`PG_MAJOR=16`), pins `/usr/lib/postgresql/16/bin`, runs `lint`, `build`, `npm test` (65/65 including live `tests/db.live.test.ts`), `test:ui`, clean `db:migrate`/`db:seed`, clean & overwrite `db-backup.sh`/`db-restore.sh` verification (schemas, tables, indexes, functions, RLS policies, constraints, triggers, rows), and Playwright Chromium E2E tests.
3. **`docker-smoke`**: Builds the multi-stage production `Dockerfile` and verifies `/api/v1/health/live`, `/api/v1/openapi.json`, SPA HTML, and `src/worker.ts`.

### Database Backup & Restore
`scripts/db-backup.sh` / `scripts/db-restore.sh` (Linux/macOS) and `scripts/db-backup.ps1` / `scripts/db-restore.ps1` (Windows) wrap `pg_dump` / `pg_restore` with `--exit-on-error`, conditional `--clean --if-exists` for populated targets, and server-vs-client major version guards (`.sh` scripts).

---

## Platform Roadmap

| Phase / Track | Scope | Status |
|---|---|---|
| **Phase 1 — Core Foundation & Web/API (`001`–`011`)** | Modular monolith, multi-tenancy, RBAC (19 Phase-1 permissions), RLS & immutability, transactional RPCs, outbox/worker, Resend + SMTP, LeadFlow & HRFlow, En/Ta UI, OpenAPI & Docker | **Implemented & CI-Verified** *(live prod verification pending)* |
| **Phase 2 — Web/PWA, Sync, AI Capture, Worker Routing & ArtCraft (`012`–`017`)** | M1 observability/scale, M2 IndexedDB offline sync + device pairing + installable PWA, M3 Gemini OCR/voice/text + human review, M4 cloud/local worker routing + crash recovery, M5 ArtCraft Creative Studio (23 built-in permissions total), and forward RLS hardening migration `017` | **Implemented & CI-Verified** *(run `50737462719`; live Gemini, Supabase & multi-device checks pending)* |
| **Deferred — Native Android Field Client** | Kotlin mobile app with native camera/file adapters | Planned (Not Started) |
| **Deferred — Desktop Installers & SDK** | Native Ubuntu/Windows packaging (Tauri/AppImage) and third-party module developer SDK | Planned (Not Started) |
| **Deferred — Advanced LAN & External Creative Adapters** | LAN-only peer discovery, multi-PC GPU/compute pooling, and external adapters (e.g., ComfyUI) | Planned (Not Started) |

---

## Documentation
- [`docs/PRODUCTION_DEPLOYMENT.md`](./docs/PRODUCTION_DEPLOYMENT.md) — Production deployment runbook for Supabase, Gmail SMTP, Cloud Run, optional Gemini AI, and cloud/local workers
- [`docs/RELEASE_CHECKLIST.md`](./docs/RELEASE_CHECKLIST.md) — Completed local/CI verification, pending live infrastructure checks, and deferred native/LAN scope
- [`docs/decisions/ADR-001-architecture.md`](./docs/decisions/ADR-001-architecture.md) — Modular Monolith architectural decision record
- [`docs/decisions/ADR-002-typescript-supabase.md`](./docs/decisions/ADR-002-typescript-supabase.md) — TypeScript runtime & Supabase Auth/PostgREST dependency
- [`docs/decisions/ADR-003-apps-source-of-truth.md`](./docs/decisions/ADR-003-apps-source-of-truth.md) — Runtime source of truth (`src/` + `apps/*`) vs workspace `packages/*`
- `/api/v1/openapi.json` — Live OpenAPI 3.1 endpoint schema served by the running API