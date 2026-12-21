# ForgeCore Release Checklist, Manual QA Runbooks & Scope (Phase 1 + Phase 2 M1–M5)

## Completed & Verified Locally (No External Infrastructure Required)

### Phase 1 — Core Foundation & Web/API (`001`–`011`)
- **Authentication & Invitation Hijack Prevention**: Minimum 10-character passwords (`POST /api/v1/auth/register`), email confirmation required before `/api/v1/me` or claiming pending `invited` memberships (`403 EMAIL_NOT_VERIFIED`), and global session revocation (`POST /api/v1/auth/logout`, fail-closed `503` on verification errors).
- **RBAC, Org-Scoped Permissions & Production CORS**: 19 Phase-1 built-in permissions (9 core + 5 LeadFlow + 5 HRFlow), org-scoped custom permissions (migration `009`), domain permission enforcement, and production/staging CORS lockdown (`src/app-server.ts`).
- **Workflow Transitions, Soft Deletes & Audit Immutability**: Server-enforced LeadFlow and HRFlow state machines (`422 INVALID_TRANSITION`), consistent `deleted_at` filtering, append-only `audit_logs` trigger, and `RECORD_DELETED` audit/outbox emission.
- **Transactional Writes & Worker Processing**: Atomic RPC dispatch/rollback (`008_transactional_rpcs.sql`) and standalone `runWorkerCycle()` (`src/worker.ts`) processing `outbox_events`, `background_jobs`, and expired security record cleanup.
- **OpenAPI 1:1 Parity, UI & Localization**: Single OpenAPI 3.1 contract (`src/core/openapi.ts`) parity-tested 1:1 against every Express route/method; English (`en-US`) and Tamil (`ta-IN`) UI localization (`tests/ui/components.test.tsx`).

### Phase 2 — Web/PWA, Sync, AI Capture, Worker Routing & ArtCraft (`012`–`017`)
- **M1 — Observability, Worker Scale & Distributed Rate Limits (`012`)**: Trace context propagation, optional unauthenticated OTLP/HTTP JSON exporter, keyset cursor pagination, `worker_nodes`, `rate_limit_buckets`, and `FOR UPDATE SKIP LOCKED` claiming RPCs.
- **M2 — Offline Storage, Sync, Device Pairing & Installable Web PWA (`013`)**: IndexedDB offline queue & snapshots (`src/lib/offline-store.ts`), delta sync, optimistic concurrency (`version`), conflict queue (`sync_conflicts`), multi-device pairing & revocation (`paired_devices`), and web PWA manifest/icons/service worker.
- **M3 — Multimodal AI Capture & Human Review (`014`)**: Gemini-backed OCR image/PDF, voice audio, and text note extraction pipeline (`src/core/ai-extractor.ts`, `src/core/ai-routes.ts`) with human review queue (`ai_review_items`).
- **M4 — Local/Cloud Worker Routing & Crash Recovery (`015`)**: `execution_target` (`any` / `cloud` / `local`), `target_device_id`, `required_capabilities`, worker mode/device heartbeats, retry backoff, and stale-lease crash recovery.
- **M5 — ArtCraft Creative Studio (`016`)**: Standalone `apps/artcraft` module (`variation.artcraft`), 4 `artcraft.*` permissions (**23 built-in permissions total**), starter workspace defaults, and responsive Studio Board UI.
- **Forward RLS Hardening Migration (`017`)**: `017_tighten_org_memberships_rls_forward.sql` idempotently applies the `auth.uid()`-scoped `org_memberships_tenant_select` RLS policy to existing databases that previously recorded an older revision of `004`. Its rollback (`017_tighten_org_memberships_rls_forward.down.sql`) intentionally leaves the tightened policy in place.

## GitHub Actions CI Status
Last passing run on `main`: **`50737462719`** (commit `f41341be`, `run_number: 24` — all 3 jobs green, **0 warning/error annotations**):
- **`secret-and-dependency-scan`**: success (0 annotations).
- **`validate-and-live-db`**: success (0 annotations; 65/65 tests including live PostgreSQL 16 `tests/db.live.test.ts` with `001`–`017` up/down and legacy `004` → `017` upgrade regression, `db:migrate`, `db:seed`, PG 16 backup/restore + overwrite restore asserting `MIG_COUNT >= 17` and `org_memberships_tenant_select` containing `auth.uid()`, `test:ui`, Playwright Chromium E2E).
- **`docker-smoke`**: success (0 annotations; Node.js 24 actions `docker/setup-buildx-action@v4` and `docker/build-push-action@v7`).

> **Pending Follow-Up Push**: Two post-audit hardening fixes (`src/core/config.ts` blank/invalid env resilience and `scripts/db-backup.ps1` / `scripts/db-restore.ps1` PG major version guards) plus regression tests were applied locally and should be pushed to `main` to keep CI synchronized.

## Mandatory Live External Infrastructure Checks (Required Before Production Sign-Off)

Execute each procedure against a **staging / non-production** environment first. Never run destructive tests (rollback, crash simulation, restore overwrite) against production.

### 1. Live Gemini OCR, PDF, and Voice Extraction
1. Set `GEMINI_API_KEY` in the staging API environment (Secret Manager) and confirm `GET /api/v1/health/ready` is healthy.
2. Sign in as a verified org member with `records.write` (or domain create permission) and open **AI Capture / Review**.
3. Submit **one real image (OCR receipt/form)**, **one multi-line PDF document**, and **one short voice audio recording** via `POST /api/v1/tenants/ai/extract` (or the UI uploader).
4. Call `GET /api/v1/tenants/ai/reviews` and verify all three extractions appear with `pending` status, extracted structured fields, and no raw API key/prompt leakage in logs.
5. Approve one item via `POST /api/v1/tenants/ai/reviews/{reviewId}/approve` and confirm a validated record appears in `tenant_records` with a linked `audit_logs` entry.
6. Reject one item via `POST /api/v1/tenants/ai/reviews/{reviewId}/reject` and confirm no record is created and rejection is audited.
7. Confirm invalid/unconfigured keys return a structured error rather than crashing the API.

### 2. Offline Sync Across Two Devices
1. Open the deployed HTTPS PWA on **Device A** (e.g., laptop Chromium) and **Device B** (e.g., phone Safari/Chrome), sign into the same organization.
2. Confirm both devices load the latest baseline via `GET /api/v1/tenants/sync/pull` and install/register the service worker.
3. Put **Device A** offline (DevTools Offline / Airplane Mode), create 1 new record and edit 1 existing record; verify both queue in IndexedDB and the offline banner shows pending mutations.
4. While Device A is still offline, edit the **same existing record** on **Device B** so the server `version` increments.
5. Bring **Device A** back online; verify `POST /api/v1/tenants/sync/push` delivers the newly created record, detects `VERSION_CONFLICT` on the edited record, and surfaces it in `GET /api/v1/tenants/sync/conflicts`.
6. Resolve the conflict via `POST /api/v1/tenants/sync/conflicts/{conflictId}/resolve` (`local`, `server`, or `merge`) and run `GET /api/v1/tenants/sync/pull` on both devices to confirm convergence.

### 3. Device Pairing and Revocation
1. On **Device A** (owner/admin), call `POST /api/v1/tenants/devices/pair-code` (or click **Generate Pair Code** in **Sync & Devices**).
2. On **Device B**, claim the code using `POST /api/v1/tenants/devices/claim` with a distinct `deviceId`.
3. Verify the device appears in `GET /api/v1/tenants/devices` and send a heartbeat via `POST /api/v1/tenants/devices/{deviceId}/heartbeat`, confirming `last_seen_at` and declared capabilities update.
4. Revoke **Device B** via `DELETE /api/v1/tenants/devices/{deviceId}`.
5. Attempt `POST /api/v1/tenants/devices/{deviceId}/heartbeat` and `POST /api/v1/tenants/sync/push` from the revoked `deviceId` and confirm rejection.
6. Attempt pairing code reuse after claim/expiry and confirm rejection.

### 4. Cloud/Local Worker Routing and Crash Recovery
1. Start a **cloud worker** (`WORKER_MODE=cloud`, `WORKER_CAPABILITIES=outbox,jobs`) and a **local worker** (`WORKER_MODE=local`, `WORKER_DEVICE_ID=<paired-device-id>`, `WORKER_CAPABILITIES=jobs,local_fs`) against staging Supabase.
2. Confirm both appear as `online` in `GET /api/v1/tenants/workers` with accurate `workerMode` and `deviceId`.
3. Enqueue one cloud job (`executionTarget: "cloud"`) and one local job (`executionTarget: "local"`, `targetDeviceId: "<paired-device-id>"`, `requiredCapabilities: ["local_fs"]`) via `POST /api/v1/tenants/jobs`.
4. Verify the cloud worker claims **only** the cloud job (plus outbox dispatch) and the local worker claims **only** the matching local job (skipping global outbox dispatch).
5. Enqueue a job with a mismatched `targetDeviceId` or missing capability and verify neither worker claims it.
6. **Crash recovery:** While a worker holds a running job lease (`WORKER_LEASE_SECONDS=15`), forcefully stop (`SIGKILL`) that worker process. Wait for lease expiry (`>15s`) with a second worker online; confirm the second worker reclaims the stale job, increments `attempts`, and completes it without duplicate side effects.

### 5. Gmail SMTP Delivery
1. Confirm `GMAIL_USER`, `GMAIL_APP_PASSWORD` (16-char Google App Password with 2-Step Verification enabled), and optionally `EMAIL_FROM` are set in Secret Manager on both API and worker services.
2. Send a test email via `POST /api/v1/tenants/notifications` (`channel: "email"`, controlled test inbox recipient).
3. Verify the notification record in `GET /api/v1/tenants/notifications` transitions to `delivered` and the message arrives in the recipient inbox (check spam folder and SPF/DKIM headers).
4. Opt the test recipient out via `PUT /api/v1/tenants/notifications/preferences` (`unsubscribed: true`) and confirm subsequent email sends are suppressed/skipped appropriately; restore preference afterward.
5. Verify no `GMAIL_APP_PASSWORD` value appears in structured logs.

### 6. Staging Database Backup and Restore
1. Confirm PostgreSQL **16** client tools are active: `pg_dump --version`, `pg_restore --version`, and `psql --version` all report major version `16`.
2. Run a backup of the **staging** database (never pass production URLs to restore commands):
   ```bash
   bash scripts/db-backup.sh "$STAGING_DATABASE_URL" /tmp/fc-staging-backups
   ```
3. Create a **clean disposable staging restore DB** and restore the `.dump` file:
   ```bash
   BACKUP_FILE="$(ls -1t /tmp/fc-staging-backups/*.dump | head -n 1)"
   bash scripts/db-restore.sh "$BACKUP_FILE" "$STAGING_RESTORE_URL"
   ```
4. Verify restored schema integrity:
   - `public.schema_migrations` count is **`>= 17`** (includes `017_tighten_org_memberships_rls_forward.sql`).
   - `public.permissions` global count (`organization_id IS NULL`) is **`>= 23`**.
   - `pg_policies` confirms `org_memberships_tenant_select` includes `auth.uid()`.
   - `pg_constraint`, `pg_indexes`, triggers (`trg_audit_logs_immutable`), and `organizations` row counts match the source staging DB.
5. Re-run `bash scripts/db-restore.sh "$BACKUP_FILE" "$STAGING_RESTORE_URL"` to confirm overwrite restore succeeds with identical row counts and RLS policy.
6. Remove temporary backup dumps containing tenant data from local disk after verification.

## Configuration Gap / Operational Note
- **Runtime Startup Validation**: `server.ts` / `src/worker.ts` use `src/core/config.ts` (`loadRuntimeConfig()`), which intentionally does **not** fail fast via `packages/config`'s `loadConfig()` on missing secrets (so Docker smoke tests can boot without live credentials). Operators must verify all production secrets and confirm `GET /api/v1/health/ready` before routing live traffic.
- **OTLP Auth Headers**: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` sends unauthenticated JSON `POST` requests. Use a local OpenTelemetry Collector proxy if forwarding to a SaaS endpoint requiring `Authorization` headers.

## Explicitly Deferred (Phase 3+ / Native — Not Started)
- Native Android application & Kotlin camera/file native adapters
- Native Windows / Ubuntu desktop installers (Tauri / AppImage) and third-party module SDK
- LAN-only peer discovery, multi-PC GPU/compute pooling, and external creative adapters (e.g., ComfyUI)
