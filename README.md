# ForgeCore — Modular Business Application Platform

ForgeCore is a reusable, multi-tenant modular business application foundation. Independent domain applications (**LeadFlow** and **HRFlow**) consume ForgeCore's shared packages without depending on each other.

## Architecture & Packages

- `packages/config` (`@forgecore/config`): Zod environment validation (`development | test | staging | production`) and structured JSON logging with secret redaction.
- `packages/contracts` (`@forgecore/contracts`): Versioned API error/pagination/event contracts and OpenAPI 3.1 generator (`/api/v1/openapi.json`).
- `packages/auth` (`@forgecore/auth`): Identity-provider adapter interface, JWT/API-key helpers, and session revocation store.
- `packages/tenancy` (`@forgecore/tenancy`): Organization context resolution, `invited | active | suspended | revoked` membership enforcement, and anti-override guards.
- `packages/authorization` (`@forgecore/authorization`): RBAC permission registry and resource-level policy engine.
- `packages/audit` (`@forgecore/audit`): Append-only audit writer with PII/credential redaction.
- `packages/events` (`@forgecore/events`): Transactional outbox, at-least-once dispatcher, idempotent consumer deduplication, exponential backoff, and dead-letter replay.
- `packages/jobs` (`@forgecore/jobs`): Tenant-isolated background job queue with leases, heartbeats, timeouts, cancellation, and metrics.
- `packages/notifications` (`@forgecore/notifications`): In-app, email (Resend), and SMS notification adapters with recipient unsubscribe preferences.
- `packages/integrations` (`@forgecore/integrations`): Integration adapter interface, AES-256-GCM credential encryption, SSRF protection, and HMAC-SHA256 webhook signing/verification.
- `packages/module-sdk` (`@forgecore/module-sdk`): Module manifest schema, dependency checks, and non-destructive disable / confirmed uninstall lifecycle.
- `packages/ui`, `packages/app-shell`, `packages/api-client`: Reusable React 19 UI, configurable AppShell, and typed API client.
- `apps/leadflow` & `apps/hrflow`: Independent domain applications consuming ForgeCore packages with zero cross-dependency.

## Local Setup

1. Copy `.env.example` to `.env` and fill in your Supabase / PostgreSQL credentials.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Run database migrations and seed (requires `DATABASE_URL`):
   ```bash
   npm run db:migrate
   npm run db:seed
   ```
4. Start the API + Vite dev server and optional background worker:
   ```bash
   npm run dev
   npm run worker
   ```
5. Or run the full stack via Docker Compose:
   ```bash
   docker compose up --build
   ```

## Testing

Run backend, acceptance, architecture-boundary, security, UI component, build, and lint checks:

```bash
npm run test:all
```

Run Playwright browser E2E, responsive (360px / tablet / desktop), and keyboard tests:

```bash
npm run test:e2e
```

Live PostgreSQL migration & RLS tests (`tests/db.live.test.ts`) run automatically as part of `npm test` when `DATABASE_URL` is configured, and skip safely when `DATABASE_URL` is absent.

## Backup & Restore

- Backup: `powershell -File scripts/db-backup.ps1` (outputs custom-format `.dump` files to `./backups`, 30-day retention recommended off-host)
- Restore: `powershell -File scripts/db-restore.ps1 -BackupFile .\backups\forgecore_YYYYMMDD_HHMMSS.dump`
- Rollback latest migration: `npm run db:rollback`

## Explicitly Deferred (Phase 2+)

- Android application, Windows/Ubuntu desktop installers, offline sync & conflict resolution
- OCR, voice transcription, AI structured extraction, local/cloud AI worker routing, ArtCraft integration, and multi-PC job pooling
- See [docs/RELEASE_CHECKLIST.md](docs/RELEASE_CHECKLIST.md) for the complete release scope and limitations.
