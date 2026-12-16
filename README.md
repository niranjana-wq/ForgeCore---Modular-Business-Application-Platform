# ForgeCore — Modular Business Application Platform

> **One reusable, secure, multi-tenant business operating foundation—built so organizations only enable the workflows they need, and independent domain apps can scale without modifying the core.**

ForgeCore is an industry-neutral, multi-tenant business platform engineered with **TypeScript, React 19, Express 5, and Supabase (PostgreSQL + GoTrue Auth + PostgREST)**. Instead of rebuilding authentication, multi-tenancy, permissions, audit trails, outbox event delivery, and notifications for every new business product, ForgeCore provides a hardened **Modular Monolith** core alongside independent domain applications (**LeadFlow** and **HRFlow**) that plug into strict platform contracts.

---

## Project Vision

Most small and mid-sized businesses rely on disconnected tools—paper registers, spreadsheets, chat threads, and single-purpose SaaS apps—for CRM, operations, HR, inventory, and approvals. ForgeCore solves this with a single unified architecture:

- **Industry-Neutral Core:** Organizations, memberships, RBAC, module registries, configurable record schemas, audit logs, background jobs, notifications, webhooks, and APIs live in a clean core that makes zero industry assumptions.
- **Independent Domain Modules ("Variations"):** Industry workflows (such as CRM pipelines and HR leave approvals) define declarative manifests, permissions, and state transitions in `apps/*` without altering core tables or auth logic.
- **Supabase-Backed Multi-Tenant Architecture:** Uses Supabase Auth (`supabase.auth`) for verified user identity and PostgREST / transactional PostgreSQL RPCs (`supabase.rpc`) with Row-Level Security (RLS) defense-in-depth. Can target Supabase Cloud or a self-hosted Supabase stack (plain PostgreSQL alone does not run the API/worker; see [ADR-002](./docs/decisions/ADR-002-typescript-supabase.md)).
- **Built for Incremental Multi-Device Expansion:** API-first contracts (`/api/v1/*` + OpenAPI 3.1) and a durable PostgreSQL-backed outbox/job engine prepare the same core for web, mobile (Android), and future AI/OCR extraction pipelines.

---

## Key Capabilities (Phase 1)

### Multi-Tenancy & Organization Governance
- Strict tenant isolation via authenticated membership checks, explicit `X-Organization-Id` context scoping, and PostgreSQL RLS policies.
- Direct `authenticated` PostgREST table reads on sensitive tenant tables (`tenant_api_keys`, `audit_logs`, `tenant_records`, `tenant_modules`, `notification_records`) are revoked (migration `007`); browser clients use `/api/v1/*`.
- Atomic organization creation, record writes, and imports via transactional PostgreSQL RPC functions (migration `008`) so data, audit logs, and outbox events commit or roll back together.
- Normalized organization name and slug uniqueness enforcement (`409 DUPLICATE_ORGANIZATION`), configurable per-tenant quotas (`maxMembers`, `maxRecords`, `maxApiKeys`), and soft deletion (`deleted_at`).

### Authentication, RBAC & Session Security
- **Verified Registration & Invitation Protection:** Accounts require a minimum **10-character** password and verified email before accessing `/api/v1/me` or claiming pending `invited` memberships (`403 EMAIL_NOT_VERIFIED`).
- **Dual Auth:** Supabase JWT verification for interactive users plus SHA-256 hashed, scoped API keys (`fc_...`) for programmatic automation.
- **Server-Side Session Revocation:** `POST /api/v1/auth/logout` invokes `supabase.auth.admin.signOut(..., 'global')` and records tokens in `revoked_sessions`. Revocation verification fails closed (`503 SESSION_VERIFICATION_UNAVAILABLE`) on database errors.
- **Fine-Grained RBAC & Org-Scoped Permissions:** System roles (`owner`, `admin`, `operator`, `viewer`), custom organization roles, and **19 built-in permissions** (9 core + 5 LeadFlow + 5 HRFlow) plus custom organization-scoped permissions (`POST /api/v1/tenants/permissions`, isolated by `organization_id` per migration `009`).
- **Last-Owner Protection:** Prevents demoting, suspending, or removing the sole active organization owner (`LAST_OWNER_PROTECTED`).

### Declarative Module Registry & Domain Applications
- **Core Records (`core.records`):** Baseline tenant-scoped records with customizable metadata.
- **LeadFlow (`variation.leadflow`):** Independent HVAC & plumbing sales pipeline with server-enforced stage transitions (`new` → `qualified` → `estimate_sent` → `won` / `lost`; invalid jumps return `422 INVALID_TRANSITION`), domain RBAC (`leads.create`, `leads.read`, `leads.assign`, `leads.estimate`, `leads.close`), and interactive Kanban Pipeline Board.
- **HRFlow (`variation.hrflow`):** Independent employee directory and leave approval workflows with server-enforced transitions (`submitted` → `manager_review` → `approved` / `rejected` → `completed`) and domain RBAC (`employees.read`, `employees.write`, `leave.request`, `leave.approve`, `attendance.record`).
- **Custom Runtime Modules:** Organizations can register additional declarative variation modules and custom fields dynamically while preserving tenant isolation.

### Reliability, Events & Background Processing
- **Transactional Outbox & Idempotent Consumers:** `outbox_events` paired with `processed_events` deduplication for at-least-once webhook and workflow delivery.
- **Durable Background Worker (`src/worker.ts`):** PostgreSQL-backed job leasing, heartbeat extension, stale-lease recovery, bounded exponential backoff, dead-letter queue (`dead_letter`) manual replay, and expired `revoked_sessions` / `idempotency_keys` cleanup.
- **Idempotency Keys:** Request deduplication via `Idempotency-Key` headers on write endpoints (`409 IDEMPOTENCY_KEY_REUSED` on payload mismatch).

### Notifications & Multi-Transport Email Delivery
- **In-App Notification Inbox (`in-app` and `email` channels):** Top-bar slide-over inbox with channel/status filtering (`All`, `In-App`, `Email`, `Failed / Queued`), full message bodies, and one-click retry for failed deliveries.
- **Resend HTTPS API:** Built-in transient retry (`429` / `5xx`), structured error diagnostics, and automatic sandbox fallback to `ForgeCore <onboarding@resend.dev>` when `EMAIL_FROM` references an unverified public webmail domain (e.g., `@gmail.com`).
- **Gmail & Custom SMTP (`nodemailer`):** Zero-code switching to `smtp.gmail.com:465` TLS (using `GMAIL_USER` + `GMAIL_APP_PASSWORD`) or any custom SMTP server for external recipient delivery without a custom DNS domain.
- **Recipient Opt-Out Preferences:** Per-recipient notification preferences enforced before dispatch and retries.

### Security, Integrations, Localization & Observability
- **Webhook Hardening:** SSRF endpoint validation (blocks loopback, link-local metadata IPs, private RFC1918 ranges, non-HTTP schemes) and HMAC-SHA256 payload signatures with dual-key secret rotation support.
- **Encrypted Integration Vault:** Credentials encrypted at rest with AES-256-GCM (`FORGECORE_ENCRYPTION_KEY`).
- **Immutable Audit Trail:** Append-only `audit_logs` protected at the PostgreSQL level by immutability triggers (`ON DELETE RESTRICT` on `organization_id` foreign key), correlation IDs (`X-Correlation-Id`), automated secret redaction, and CSV/JSON export.
- **Production CORS Lockdown:** In `production` / `staging`, empty or wildcard `CORS_ALLOWED_ORIGINS` is restricted to same-origin and configured `APP_URL` / `SHARED_APP_URL` origins.
- **UI Localization:** English (`en`) and Tamil (`ta`) UI switcher in the App Shell header (`src/lib/i18n.ts`).
- **Health Probes & Telemetry:** Liveness (`/api/v1/health/live`), startup (`/api/v1/health/startup`), readiness (`/api/v1/health/ready`), and Prometheus/JSON metrics (`/api/v1/metrics`).
- **OpenAPI 3.1 Contract:** Single source of truth in `src/core/openapi.ts`, served live at `/api/v1/openapi.json` and parity-checked against all Express routes.

---

## Architecture & Workspace Layout

ForgeCore follows a **Modular Monolith** architecture ([ADR-001](./docs/decisions/ADR-001-architecture.md), [ADR-003](./docs/decisions/ADR-003-apps-source-of-truth.md)). The live runtime lives in `server.ts`, `src/`, and `apps/*`, while root `packages/*` remain decoupled architectural reference/contract libraries verified by `tests/acceptance.test.ts`:

```text
.
├── server.ts                         # Express 5 API + Vite SPA dev/prod entry point (port 3000)
├── src/
│   ├── app-server.ts                 # Express app factory, security middleware, CORS, routes
│   ├── worker.ts                     # Standalone outbox, background job & expired security record worker
│   ├── core/                         # Core tenancy, RBAC, audit, outbox, email, security, OpenAPI
│   ├── apps/variations/registry.ts   # Declarative module catalog & quota resolution
│   ├── components/ & views/          # React 19 UI screens, Notification Inbox, Pipeline & HR views
│   ├── lib/i18n.ts                   # English & Tamil UI translations
│   └── packages/                     # Runtime Client SDK, App Shell & Design System UI primitives
├── apps/                             # Domain variation manifests, permissions & state-transition rules (used at runtime)
│   ├── leadflow/                     # LeadFlow CRM variation package (5 permissions + stage rules)
│   └── hrflow/                       # HRFlow HR & leave approval package (5 permissions + status rules)
├── packages/                         # Decoupled contract & reference libraries enforced by tests/acceptance.test.ts
├── supabase/migrations/              # Ordered SQL up & down migrations (001 through 011)
├── scripts/                          # Migration runner, DB seeder & Linux/Windows backup/restore tools
└── tests/                            # Unit, boundary, API integration, live Postgres, UI & E2E suites
```

---

## Database Schema & Migrations

Migrations live in `supabase/migrations/` with matching `.down.sql` rollback scripts (tracked in `public.schema_migrations` by both `scripts/db-migrate.ts` and `scripts/docker-init-db.sh`):

| Migration | Scope |
|---|---|
| `001_forgecore_schema.sql` | Core `users`, `organizations`, `organization_memberships`, `roles`, `permissions`, `role_permissions`, `membership_roles`, `audit_logs`, `outbox_events`, `notification_records`, `integration_records`, `tenant_modules`, `tenant_records`, `tenant_api_keys` |
| `002_api_keys.sql` | Idempotent `tenant_api_keys` indexes & RLS policy alignment |
| `003_lifecycle_jobs_and_dlq.sql` | `revoked` memberships, soft deletes (`deleted_at`), outbox DLQ scheduling, `processed_events`, `background_jobs`, `notification_preferences`, encrypted credentials on `integration_records`, `idempotency_keys`, `revoked_sessions` |
| `004_rls_and_audit_immutability.sql` | Row Level Security (RLS) policies for tenant isolation + append-only trigger on `audit_logs` |
| `005_revoked_sessions_rls_hardening.sql` | Tightened RLS policies on `revoked_sessions` |
| `006_internal_tables_rls_hardening.sql` | RLS hardening across internal platform, outbox, job, and idempotency tables |
| `007_revoke_direct_client_select.sql` | Revokes direct `authenticated` SELECT on `tenant_api_keys`, `audit_logs`, `tenant_records`, `tenant_modules`, `notification_records` |
| `008_transactional_rpcs.sql` | Atomic PostgreSQL `rpc()` functions for org creation, record create/update/delete, import, and API key creation |
| `009_org_scoped_permissions.sql` | Nullable `organization_id` on `permissions` with partial unique indexes so custom permissions stay tenant-isolated |
| `010_constraints_indexes_cleanup.sql` | Role uniqueness indexes, case-insensitive user email index, notification/integration composite indexes, `ON DELETE RESTRICT` on `audit_logs` |
| `011_drop_unused_module_installations_and_sms.sql` | Drops unused `module_installations` table and restricts notification channel CHECK constraints to `('in-app', 'email')` |

---

## Getting Started

### 1. Prerequisites
- **Node.js 22+** and **npm 10+**
- A **Supabase** project (Cloud or self-hosted Supabase GoTrue + PostgREST) — required for API/worker runtime
- Optional: **Docker** + **PostgreSQL 16** for local migration/RLS testing and Mailpit SMTP trapping

### 2. Install Dependencies
```bash
npm install
```

### 3. Configure Environment Variables
Copy `.env.example` to `.env` (or configure secrets in your hosting provider) and set the required values:

```bash
cp .env.example .env
```

| Variable | Required | Description |
|---|---|---|
| `NODE_ENV` | Yes | `development`, `test`, `staging`, or `production` |
| `PORT` / `HOST` | No | Server bind address (defaults to `0.0.0.0:3000`) |
| `CORS_ALLOWED_ORIGINS` | Prod | Comma-separated allowed frontend origins (empty/wildcard locked down in `production`/`staging`) |
| `SUPABASE_URL` | Yes | Supabase project URL |
| `SUPABASE_ANON_KEY` | Yes | Supabase public anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Supabase service role key (server-side only; never exposed to client) |
| `DATABASE_URL` | CLI/Tests | Direct PostgreSQL connection string for `db:migrate`, `db:seed`, and `tests/db.live.test.ts` |
| `FORGECORE_WEBHOOK_SECRET` | Prod | 32+ char hex secret for HMAC-SHA256 webhook signing |
| `FORGECORE_ENCRYPTION_KEY` | Prod | 32+ char secret for AES-256-GCM integration credential encryption |
| `RESEND_API_KEY` | Optional | Resend API key for HTTPS email dispatch |
| `EMAIL_FROM` | Optional | Verified sender address (defaults to `ForgeCore <onboarding@resend.dev>`) |
| `GMAIL_USER` / `GMAIL_APP_PASSWORD` | Optional | Gmail SMTP credentials (`smtp.gmail.com:465`); takes precedence over Resend if set |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | Optional | Custom SMTP transport override |
| `WORKER_ID` / `WORKER_POLL_INTERVAL_MS` / `WORKER_LEASE_SECONDS` / `WORKER_MAX_ATTEMPTS` | Optional | Background worker polling and lease tuning |

### 4. Apply Database Migrations & Seed
```bash
npm run db:migrate   # Applies 001..011 in order and records schema_migrations
npm run db:seed      # Seeds 19 built-in permissions + sample LeadFlow & HRFlow orgs
npm run db:rollback  # Optional: rolls back latest applied migration
```

### 5. Run the Platform
```bash
# Terminal 1: API + React Frontend (http://localhost:3000)
npm run dev

# Terminal 2 (optional): Background Outbox & Job Worker
npm run worker
```

### 6. Run with Docker Compose (Local Postgres + Mailpit + API/Worker)
`docker-compose.yml` starts PostgreSQL 16 (auto-migrated via `001`–`011`), Mailpit SMTP trap (`http://localhost:8025`), API server, and background worker. Ensure `.env` contains valid `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` credentials for the `api` and `worker` services:
```bash
docker compose up --build
```

---

## Verification, Testing & CI/CD

### Available Scripts
| Command | Purpose |
|---|---|
| `npm test` | Node test runner covering package boundaries, security guards, tenancy, RBAC, workflows, OpenAPI parity, email, outbox, and live Postgres RLS (runs live DB suite when `DATABASE_URL` is set) |
| `npm run test:ui` | Vitest + React Testing Library component, i18n & modal verification |
| `npm run test:e2e` | Playwright browser end-to-end tests (`tests/e2e/app.spec.ts`) |
| `npm run build` | TypeScript typecheck (`tsc --noEmit`) + Vite production bundle |
| `npm run lint` | ESLint across client, server, packages, and tests |
| `npm run test:all` | Runs backend tests, UI tests, typecheck/build, and lint sequentially |

### GitHub Actions Pipeline (`.github/workflows/ci.yml`)
1. **`secret-and-dependency-scan`**: Verifies `.env` is untracked, scans for leaked secrets, and runs `npm ci` + `npm audit`.
2. **`validate-and-live-db`**: Spins up PostgreSQL 16, runs `lint`, `build`, `npm test` (including `tests/db.live.test.ts` migrations & RLS checks), `test:ui`, backup/restore verification, and Playwright Chromium E2E tests.
3. **`docker-smoke`**: Builds the multi-stage production `Dockerfile` image and verifies `/api/v1/health/live` and `/api/v1/openapi.json`.

### Database Backup & Restore
PostgreSQL backup and restore scripts (`scripts/db-backup.sh` / `scripts/db-restore.sh` for Linux/macOS and `scripts/db-backup.ps1` / `scripts/db-restore.ps1` for Windows) wrap `pg_dump` / `pg_restore` for scheduled off-host backups and recovery drills.

---

## Platform Roadmap

| Phase | Scope | Status |
|---|---|---|
| **Phase 1 — Core Foundation & Web/API** | Modular monolith, multi-tenancy, RBAC, PostgreSQL migrations (`001`–`011`) & RLS, transactional RPCs, outbox/job worker, Resend + SMTP email, LeadFlow & HRFlow variations, En/Ta UI, OpenAPI & Docker | **Implemented & Hardened (See Release Checklist)** |
| **Phase 2 — Android Field Client** | Kotlin / mobile client consuming shared API contracts with camera/file capture and offline write queue | Planned |
| **Phase 3 — Cross-Platform Web & PWA** | Responsive mobile-first dashboards, PWA offline caching, and installable web shell | Planned |
| **Phase 4 — Multi-Device Sync** | LAN/cloud device pairing, conflict resolution, and distributed worker routing | Planned |
| **Phase 5 — AI & Creative Studio** | Universal photo/voice/note inbox, local-first OCR & LLM extraction with human approval, ArtCraft/ComfyUI adapters | Planned |
| **Phase 6 — Desktop Installers & SDK** | Native Ubuntu/Windows packaging (Tauri/AppImage) and third-party module developer SDK | Planned |

---

## Documentation
- [`docs/PRODUCTION_DEPLOYMENT.md`](./docs/PRODUCTION_DEPLOYMENT.md) — Production deployment runbook for Supabase, Gmail SMTP, Google Cloud Run, and Background Worker
- [`docs/RELEASE_CHECKLIST.md`](./docs/RELEASE_CHECKLIST.md) — Phase 1 verified capabilities, external CI/DB requirements, and deferred Phase 2+ boundaries
- [`docs/decisions/ADR-001-architecture.md`](./docs/decisions/ADR-001-architecture.md) — Modular Monolith architectural decision record
- [`docs/decisions/ADR-002-typescript-supabase.md`](./docs/decisions/ADR-002-typescript-supabase.md) — TypeScript runtime & Supabase Auth/PostgREST dependency
- [`docs/decisions/ADR-003-apps-source-of-truth.md`](./docs/decisions/ADR-003-apps-source-of-truth.md) — Runtime source of truth (`src/` + `apps/*`) vs workspace `packages/*`
- `/api/v1/openapi.json` — Live OpenAPI 3.1 endpoint schema served by the running API