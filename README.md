# ForgeCore — Modular Business Application Platform

> **One reusable, secure, multi-tenant business operating foundation—built so organizations only enable the workflows they need, and independent domain apps can scale without modifying the core.**

ForgeCore is an industry-neutral, free-first, self-hostable business platform engineered with **TypeScript, React 19, Express 5, and PostgreSQL / Supabase**. Instead of rebuilding authentication, multi-tenancy, permissions, audit trails, outbox event delivery, and notifications for every new business product, ForgeCore provides a hardened **Modular Monolith** core alongside independent domain applications (**LeadFlow** and **HRFlow**) that plug into strict platform contracts.

---

## Project Vision

Most small and mid-sized businesses rely on disconnected tools—paper registers, spreadsheets, chat threads, and single-purpose SaaS apps—for CRM, operations, HR, inventory, and approvals. ForgeCore solves this with a single unified architecture:

- **Industry-Neutral Core:** Organizations, memberships, RBAC, module registries, configurable record schemas, audit logs, background jobs, notifications, webhooks, and APIs live in a clean core that makes zero industry assumptions.
- **Independent Domain Modules ("Variations"):** Industry workflows (such as CRM pipelines, HR leave approvals, field service, manufacturing, or textile tracking) run as declarative modules and workspace packages (`apps/*`) without altering core tables or auth logic.
- **Local-First & Free-First Economics:** Designed to run reliably on self-hosted Docker/PostgreSQL or Supabase free tiers, using open standards and avoiding mandatory vendor lock-in.
- **Built for Incremental Multi-Device Expansion:** API-first contracts (`/api/v1/*` + OpenAPI 3.1) and a durable PostgreSQL-backed outbox/job engine prepare the same core for web, mobile (Android), desktop workers, and future AI/OCR extraction pipelines.

---

## Key Capabilities (Phase 1)

### Multi-Tenancy & Organization Governance
- Strict tenant isolation via authenticated membership checks and explicit `X-Organization-Id` context scoping.
- Normalized organization name and slug uniqueness enforcement (`409 DUPLICATE_ORGANIZATION`).
- Configurable per-tenant quotas (`maxMembers`, `maxRecords`, `maxApiKeys`) and soft deletion (`deleted_at`).

### Authentication, RBAC & Session Security
- **Dual Auth:** Supabase JWT verification for interactive users plus SHA-256 hashed, scoped API keys (`fc_...`) for programmatic automation.
- **Server-Side Session Revocation:** Immediate token invalidation tracked in `revoked_sessions`.
- **Fine-Grained RBAC:** System roles (`owner`, `admin`, `operator`, `viewer`), custom organization roles, and 13 core/domain permissions (`orgs.manage`, `members.manage`, `roles.manage`, `audit.read`, `jobs.dispatch`, `records.read`, `records.write`, `integrations.manage`, `notifications.send`, `leads.create`, `leads.assign`, `employees.read`, `leave.approve`).
- **Last-Owner Protection:** Prevents demoting, suspending, or removing the sole active organization owner (`LAST_OWNER_PROTECTED`).

### Declarative Module Registry & Domain Applications
- **Core Records (`core.records`):** Baseline tenant-scoped records with customizable metadata.
- **LeadFlow (`variation.leadflow`):** Independent HVAC & plumbing sales pipeline with stage workflow (`new` → `qualified` → `estimate_sent` → `won`) and interactive Pipeline Board.
- **HRFlow (`variation.hrflow`):** Independent employee onboarding and leave approval workflows.
- **Custom Runtime Modules:** Organizations can register additional declarative variation modules and custom fields dynamically while preserving tenant isolation.

### Reliability, Events & Background Processing
- **Transactional Outbox & Idempotent Consumers:** `outbox_events` paired with `processed_events` deduplication for at-least-once webhook and workflow delivery.
- **Durable Background Worker (`src/worker.ts`):** PostgreSQL-backed job leasing, heartbeat extension, stale-lease recovery, bounded exponential backoff, and dead-letter queue (`dead_letter`) manual replay.
- **Idempotency Keys:** Request deduplication via `Idempotency-Key` headers on write endpoints (`409 IDEMPOTENCY_KEY_REUSED` on payload mismatch).

### Notifications & Multi-Transport Email Delivery
- **In-App Notification Inbox:** Top-bar slide-over inbox with channel/status filtering (`All`, `In-App`, `Email`, `Failed / Queued`), full message bodies, and one-click retry for failed deliveries.
- **Resend HTTPS API:** Built-in transient retry (`429` / `5xx`), structured error diagnostics, and automatic sandbox fallback to `ForgeCore <onboarding@resend.dev>` when `EMAIL_FROM` references an unverified public webmail domain (e.g., `@gmail.com`).
- **Gmail & Custom SMTP (`nodemailer`):** Zero-code switching to `smtp.gmail.com:465` TLS (using `GMAIL_USER` + `GMAIL_APP_PASSWORD`) or any custom SMTP server for external recipient delivery without a custom DNS domain.
- **Recipient Opt-Out Preferences:** Per-recipient notification preferences enforced before dispatch and retries.

### Security, Integrations & Observability
- **Webhook Hardening:** SSRF endpoint validation (blocks loopback, link-local metadata IPs, private RFC1918 ranges, non-HTTP schemes) and HMAC-SHA256 payload signatures with dual-key secret rotation support.
- **Encrypted Integration Vault:** Credentials encrypted at rest with AES-256-GCM (`FORGECORE_ENCRYPTION_KEY`).
- **Immutable Audit Trail:** Append-only `audit_logs` protected at the PostgreSQL level by immutability triggers, correlation IDs (`X-Correlation-Id`), automated secret redaction, and CSV/JSON export.
- **Health Probes & Telemetry:** Liveness (`/api/v1/health/live`), startup (`/api/v1/health/startup`), readiness (`/api/v1/health/ready`), and Prometheus/JSON metrics (`/api/v1/metrics`).
- **OpenAPI 3.1 Contract:** Live specification served at `/api/v1/openapi.json`.

---

## Architecture & Workspace Layout

ForgeCore follows a **Modular Monolith** architecture ([ADR-001](./docs/decisions/ADR-001-architecture.md)) using npm workspaces so core platform capabilities remain strictly decoupled from domain modules:

```text
.
├── server.ts                         # Express 5 API + Vite SPA dev/prod entry point (port 3000)
├── src/
│   ├── app-server.ts                 # Express app factory, security middleware, CORS, OpenAPI, routes
│   ├── worker.ts                     # Standalone outbox & background job polling worker
│   ├── core/                         # Core tenancy, RBAC, audit, outbox, email, security, OpenAPI
│   ├── apps/variations/registry.ts   # Declarative module catalog & quota resolution
│   ├── components/ & views/          # React 19 UI screens, Notification Inbox, Pipeline & HR views
│   └── packages/                     # Client SDK, App Shell & Design System UI primitives
├── packages/                         # Decoupled workspace contracts & domain-neutral libraries
│   ├── config/                       # Typed env loader & structured redacting logger
│   ├── contracts/                    # Shared OpenAPI & platform DTO contracts
│   ├── auth/ & authorization/        # Session revocation & permission policy engine
│   ├── tenancy/                      # Strict tenant boundary guards
│   ├── audit/ & events/ & jobs/      # Audit store, outbox dispatcher & lease-based job queue
│   ├── integrations/ & notifications/# AES-256-GCM vault, HMAC webhooks & notification adapters
│   ├── module-sdk/                   # Lifecycle manifest & module installation validation
│   └── ui/ & app-shell/ & api-client/# Reusable frontend foundation packages
├── apps/                             # Independent domain applications built on ForgeCore contracts
│   ├── leadflow/                     # LeadFlow CRM variation package
│   └── hrflow/                       # HRFlow HR & leave approval package
├── supabase/migrations/              # Ordered SQL up & down migrations (001 through 006)
├── scripts/                          # Migration runner, DB seeder & PowerShell backup/restore tools
└── tests/                            # Unit, boundary, API integration, live Postgres, UI & E2E suites
```

---

## Database Schema & Migrations

Migrations live in `supabase/migrations/` with matching `.down.sql` rollback scripts:

| Migration | Scope |
|---|---|
| `001_forgecore_schema.sql` | Core organizations, users, memberships, roles, permissions, module states, `tenant_records`, `audit_logs`, `outbox_events`, `notification_records`, `integration_deliveries` |
| `002_api_keys.sql` | Scoped tenant API keys (`api_keys`) with prefix & SHA-256 hash storage |
| `003_lifecycle_jobs_and_dlq.sql` | `revoked` memberships, soft deletes, outbox DLQ scheduling, `processed_events`, `background_jobs`, `notification_preferences`, `idempotency_keys`, `module_installations`, `integration_credentials`, `revoked_sessions` |
| `004_rls_and_audit_immutability.sql` | Row Level Security (RLS) policies for tenant isolation + append-only trigger on `audit_logs` |
| `005_revoked_sessions_rls_hardening.sql` | Tightened RLS policies on `revoked_sessions` |
| `006_internal_tables_rls_hardening.sql` | RLS hardening across internal platform, outbox, job, and idempotency tables |

---

## Getting Started

### 1. Prerequisites
- **Node.js 22+** and **npm 10+**
- A **Supabase** project (or local **PostgreSQL 16** via Docker Compose)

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
| `CORS_ALLOWED_ORIGINS` | Prod | Comma-separated allowed frontend origins |
| `SUPABASE_URL` | Yes | Supabase project URL |
| `SUPABASE_ANON_KEY` | Yes | Supabase public anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Supabase service role key (server-side only; never exposed to client) |
| `DATABASE_URL` | CLI/Worker | Direct PostgreSQL connection string for `db:migrate`, `db:seed`, and live DB tests |
| `FORGECORE_WEBHOOK_SECRET` | Prod | 32+ char hex secret for HMAC-SHA256 webhook signing |
| `FORGECORE_ENCRYPTION_KEY` | Prod | 32+ char secret for AES-256-GCM integration credential encryption |
| `RESEND_API_KEY` | Optional | Resend API key for HTTPS email dispatch |
| `EMAIL_FROM` | Optional | Verified sender address (defaults to `ForgeCore <onboarding@resend.dev>`) |
| `GMAIL_USER` / `GMAIL_APP_PASSWORD` | Optional | Gmail SMTP credentials (`smtp.gmail.com:465`); takes precedence over Resend if set |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | Optional | Custom SMTP transport override |
| `WORKER_ID` / `WORKER_POLL_INTERVAL_MS` / `WORKER_LEASE_SECONDS` / `WORKER_MAX_ATTEMPTS` | Optional | Background worker polling and lease tuning |

### 4. Apply Database Migrations & Seed
```bash
npm run db:migrate   # Applies 001..006 in order
npm run db:seed      # Seeds 13 core/domain permissions + sample LeadFlow & HRFlow orgs
npm run db:rollback  # Optional: rolls back latest applied migration
```

### 5. Run the Platform
```bash
# Terminal 1: API + React Frontend (http://localhost:3000)
npm run dev

# Terminal 2 (optional): Background Outbox & Job Worker
npm run worker
```

### 6. Run with Docker Compose (Full Local Stack)
Includes PostgreSQL 16 (auto-migrated), Mailpit SMTP trap (`http://localhost:8025`), API server, and background worker:
```bash
docker compose up --build
```

---

## Verification, Testing & CI/CD

### Available Scripts
| Command | Purpose |
|---|---|
| `npm test` | Node test runner covering package boundaries, security guards, tenancy, RBAC, email, outbox, and live Postgres RLS (when `DATABASE_URL` is set) |
| `npm run test:ui` | Vitest + React Testing Library component & modal verification |
| `npm run test:e2e` | Playwright browser end-to-end tests (`tests/e2e/app.spec.ts`) |
| `npm run build` | TypeScript typecheck (`tsc --noEmit`) + Vite production bundle |
| `npm run lint` | ESLint across client, server, packages, and tests |
| `npm run test:all` | Runs backend tests, UI tests, typecheck/build, and lint sequentially |

### GitHub Actions Pipeline (`.github/workflows/ci.yml`)
1. **`secret-and-dependency-scan`**: Verifies `.env` is untracked, scans for leaked JWT/Resend secrets, and runs `npm ci` + critical `npm audit`.
2. **`validate-and-live-db`**: Spins up PostgreSQL 16, runs `lint`, `build`, `npm test` (including `tests/db.live.test.ts` migrations & RLS checks), `test:ui`, and Playwright Chromium E2E tests.
3. **`docker-smoke`**: Builds the multi-stage production `Dockerfile` image and verifies `/api/v1/health/live` and `/api/v1/openapi.json`.

### Database Backup & Restore
PostgreSQL backup and restore scripts (`scripts/db-backup.sh` / `scripts/db-restore.sh` for Linux/macOS and `scripts/db-backup.ps1` / `scripts/db-restore.ps1` for Windows) wrap `pg_dump` / `pg_restore` for scheduled encrypted off-host backups and recovery drills.

---

## Platform Roadmap

| Phase | Scope | Status |
|---|---|---|
| **Phase 1 — Core Foundation & Web/API** | Modular monolith, multi-tenancy, RBAC, PostgreSQL migrations & RLS, outbox/job worker, Resend + SMTP email, LeadFlow & HRFlow variations, OpenAPI & Docker | **Complete (Release Ready)** |
| **Phase 2 — Android Field Client** | Kotlin / mobile client consuming shared API contracts with camera/file capture and offline write queue | Planned |
| **Phase 3 — Cross-Platform Web & PWA** | Responsive mobile-first dashboards, PWA offline caching, and installable web shell | Planned |
| **Phase 4 — Multi-Device Sync** | LAN/cloud device pairing, conflict resolution, and distributed worker routing | Planned |
| **Phase 5 — AI & Creative Studio** | Universal photo/voice/note inbox, local-first OCR & LLM extraction with human approval, ArtCraft/ComfyUI adapters | Planned |
| **Phase 6 — Desktop Installers & SDK** | Native Ubuntu/Windows packaging (Tauri/AppImage) and third-party module developer SDK | Planned |

---

## Documentation
- [`docs/RELEASE_CHECKLIST.md`](./docs/RELEASE_CHECKLIST.md) — Phase 1 verified capabilities and deferred Phase 2+ boundaries
- [`docs/decisions/ADR-001-architecture.md`](./docs/decisions/ADR-001-architecture.md) — Modular Monolith architectural decision record
- `/api/v1/openapi.json` — Live OpenAPI 3.1 endpoint schema served by the running API