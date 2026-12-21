# ForgeCore Production Deployment Guide

This guide covers deploying **Phase 1 and Phase 2 (M1–M5)** of ForgeCore across **Supabase**, **Google Cloud Run** (Web + API / PWA), **Gmail SMTP**, optional **Gemini AI**, and the **Background Worker Service** (cloud and local modes), based strictly on the verified production runtime (`Dockerfile`, `server.ts`, `src/worker.ts`, `src/core/config.ts`, `src/core/email.ts`, `src/core/ai-extractor.ts`, and `supabase/migrations/001`–`017`).

---

## 1. Secret & Configuration Prerequisites

Generate dedicated cryptographic secrets for staging/production (never reuse dev defaults):

```bash
# 64-char hex (32 bytes) for HMAC-SHA256 webhook signatures
openssl rand -hex 32   # -> FORGECORE_WEBHOOK_SECRET

# 64-char hex (32 bytes) for AES-256-GCM integration credential encryption
openssl rand -hex 32   # -> FORGECORE_ENCRYPTION_KEY
```

Store secrets in **Google Cloud Secret Manager** (or your CI/CD secret store), never in `.env` files committed to git.

---

## 2. Supabase Setup & Database Migrations (`001`–`017`)

ForgeCore uses Supabase Auth (`GoTrue`), PostgREST (`supabase.rpc`), and PostgreSQL Row-Level Security (RLS). Plain PostgreSQL alone does not run the API or worker without Supabase Auth/PostgREST ([ADR-002](./decisions/ADR-002-typescript-supabase.md)).

### Step 2.1 Collect Supabase Credentials
From your Supabase project (**Project Settings -> API** & **Database**):
- `SUPABASE_URL` — `https://<project-ref>.supabase.co`
- `SUPABASE_ANON_KEY` — public `anon` JWT key
- `SUPABASE_SERVICE_ROLE_KEY` — private `service_role` JWT key (server-side & worker only)
- `DATABASE_URL` — PostgreSQL 16 connection URI (Session/Direct pooler on port `5432` or `6543` with `?sslmode=require` for CLI migrations & backups)

### Step 2.2 Run Migrations (`001`–`017`) and Seed Built-in Permissions
Run from a trusted admin environment or CI deployment step with `DATABASE_URL` pointing to your Supabase PostgreSQL database:

```bash
export DATABASE_URL="postgresql://postgres:<password>@db.<project-ref>.supabase.co:5432/postgres?sslmode=require"

# Applies migrations 001 through 017 atomically and records public.schema_migrations
npm run db:migrate

# Seeds all 23 built-in permissions (19 Phase-1 + 4 ArtCraft) and sample org metadata
npm run db:seed
```

To verify applied migrations:
```sql
SELECT version, applied_at FROM public.schema_migrations ORDER BY version;
```

> **Upgrading an existing database where `004` was already applied:** Migration `017_tighten_org_memberships_rls_forward.sql` is safe and idempotent. Running `npm run db:migrate` automatically replaces any older `org_memberships_tenant_select` policy with the tightened `auth.uid()`-scoped policy without requiring manual SQL Editor edits. Its rollback script (`017_tighten_org_memberships_rls_forward.down.sql`) intentionally leaves the tightened policy in place so rolling back `017` never re-introduces cross-user membership reads.

### Step 2.3 Configure Supabase Authentication Settings
In **Supabase Dashboard -> Authentication**:
1. **Providers -> Email**: Keep **Confirm email** enabled. ForgeCore blocks unverified accounts from `/api/v1/me` and prevents claiming pending `invited` memberships until email confirmation completes (`403 EMAIL_NOT_VERIFIED`).
2. **URL Configuration -> Site URL**: Set to your production Cloud Run HTTPS URL (e.g., `https://forgecore-<hash>-uc.a.run.app` or your custom domain).
3. **Redirect URLs**: Add `https://<your-cloud-run-domain>/**`.

### Step 2.4 Verify Hardened Security Policies & Phase-2 Schema
Confirm migrations `007`, `008`, and `012`–`017` are active:
- Direct `anon`/`authenticated` `SELECT` is revoked on `tenant_api_keys`, `audit_logs`, `tenant_records`, `tenant_modules`, `notification_records`, `worker_nodes`, `rate_limit_buckets`, `paired_devices`, `sync_conflicts`, and `ai_review_items`.
- All transactional mutations and claiming queues run via `SECURITY DEFINER` RPCs (`tx_create_tenant_record`, `tx_update_tenant_record`, `tx_delete_tenant_record`, `tx_create_organization_with_defaults`, `tx_invite_member`, `tx_import_tenant_data`, `tx_claim_background_jobs`, `tx_claim_outbox_events`, `tx_heartbeat_background_job`, `tx_upsert_worker_heartbeat`, `tx_consume_rate_limit`) callable only via `service_role`.
- Confirm PostgREST schema cache sees `public.paired_devices`, `public.sync_conflicts`, and `public.ai_review_items` (reload schema cache in Supabase Dashboard if needed).

---

## 3. Gmail SMTP Setup (External Email Delivery)

ForgeCore's email dispatcher (`src/core/email.ts`) prioritizes SMTP when `GMAIL_USER` + `GMAIL_APP_PASSWORD` (or custom `SMTP_HOST`/`SMTP_USER`/`SMTP_PASS`) are configured, connecting to **`smtp.gmail.com:465` (TLS)**.

### Step 3.1 Create a Google App Password
1. Enable **2-Step Verification** on the dedicated sending Google account.
2. Open Google Account **Security -> App passwords** (`https://myaccount.google.com/apppasswords`).
3. Create an App Password (e.g., labeled `ForgeCore Prod`) and copy the 16-character password (spaces are stripped automatically by ForgeCore, or omit spaces).

### Step 3.2 Environment Variables for Gmail SMTP
Set on **both** the Cloud Run Web/API service and the Worker service:

| Variable | Value | Notes |
|---|---|---|
| `GMAIL_USER` | `noreply-app@gmail.com` | Full Gmail / Google Workspace address |
| `GMAIL_APP_PASSWORD` | `<16-char-app-password>` | Stored in Secret Manager |
| `EMAIL_FROM` | `ForgeCore <noreply-app@gmail.com>` | Optional; if omitted or left as `@resend.dev`, ForgeCore automatically uses `ForgeCore <$GMAIL_USER>` |

**Troubleshooting `EAUTH / 535`:** Confirm 2-Step Verification is active, an App Password (not your regular Google password) is stored in `GMAIL_APP_PASSWORD`, and outbound TCP port `465` is allowed (Cloud Run allows outbound `465`).

*(Alternative: set `RESEND_API_KEY` + a domain-verified `EMAIL_FROM` instead of `GMAIL_*` to use Resend HTTPS API.)*

---

## 4. Optional Phase-2 Environment Variables

Blank values in `.env` safely fall back to schema defaults without wiping unrelated settings, and invalid individual keys log a warning (key names only) and reset only the affected key. Setting explicit values is still recommended for clarity.

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | *(empty)* | Required only for live M3 AI Capture (OCR image/PDF, voice audio, and text note extraction into `ai_review_items`). Store in Secret Manager. |
| `ENABLE_IN_PROCESS_OUTBOX_SWEEP` | `true` | Set to `false` on API instances when running a dedicated `src/worker.ts` service. |
| `RATE_LIMIT_STORE` | `auto` | `auto` (uses DB-backed `tx_consume_rate_limit` when Supabase is configured, falls back to memory), `memory`, or `database`. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | *(empty)* | Optional unauthenticated OTLP/HTTP JSON trace endpoint (e.g., local Jaeger/Collector `http://localhost:4318/v1/traces`). Leave empty to skip external export; logs, trace IDs, and `/api/v1/metrics` continue working. Hosted SaaS endpoints requiring `Authorization` headers need a collector proxy. |
| `OTEL_SERVICE_NAME` | `forgecore-platform` | Service name reported on exported OTLP spans. |
| `WORKER_MODE` | `cloud` | `cloud` or `local` worker routing mode (M4). |
| `WORKER_DEVICE_ID` | *(empty)* | Optional paired device ID targeted when `WORKER_MODE=local`. |
| `WORKER_CAPABILITIES` | `outbox,jobs` | Comma-separated capability names (lowercased) matched against `background_jobs.required_capabilities`. |

> **Startup Validation Note:** The live runtime (`server.ts` / `src/worker.ts`) reads env vars through `src/core/config.ts` (`loadRuntimeConfig()`), which intentionally does **not** abort process boot on missing secrets (allowing container liveness smoke checks). Always confirm all required secrets are populated in Secret Manager and check `GET /api/v1/health/ready` returns healthy before routing production traffic.

---

## 5. Google Cloud Run Deployment (Web + API + Installable PWA)

`Dockerfile` builds a multi-stage `node:22-alpine` image serving the compiled Vite React SPA/PWA (`dist/`, including manifest, icons, and service worker) and Express 5 API (`server.ts`) on `$PORT` (Cloud Run injects `PORT=8080`).

### Step 5.1 Build and Push the Container Image
```bash
export PROJECT_ID="your-gcp-project"
export REGION="us-central1"
export REPO="forgecore"
export IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/forgecore-platform:$(git rev-parse --short HEAD)"

gcloud artifacts repositories create "$REPO" \
  --repository-format=docker \
  --location="$REGION" || true

gcloud auth configure-docker "${REGION}-docker.pkg.dev"

docker build -t "$IMAGE" .
docker push "$IMAGE"
```

### Step 5.2 Create Secrets in Secret Manager
```bash
printf '%s' "$SUPABASE_SERVICE_ROLE_KEY" | gcloud secrets create forgecore-supabase-service-role --data-file=-
printf '%s' "$FORGECORE_WEBHOOK_SECRET"   | gcloud secrets create forgecore-webhook-secret --data-file=-
printf '%s' "$FORGECORE_ENCRYPTION_KEY"   | gcloud secrets create forgecore-encryption-key --data-file=-
printf '%s' "$GMAIL_APP_PASSWORD"        | gcloud secrets create forgecore-gmail-app-password --data-file=-
# Optional: only required for live M3 Gemini AI extraction
printf '%s' "$GEMINI_API_KEY"            | gcloud secrets create forgecore-gemini-api-key --data-file=-
```

### Step 5.3 Deploy the Web + API Service
```bash
gcloud run deploy forgecore-api \
  --image="$IMAGE" \
  --region="$REGION" \
  --platform=managed \
  --allow-unauthenticated \
  --port=8080 \
  --min-instances=1 \
  --max-instances=10 \
  --cpu=1 \
  --memory=512Mi \
  --set-env-vars="NODE_ENV=production,HOST=0.0.0.0,LOG_LEVEL=info,SUPABASE_URL=${SUPABASE_URL},SUPABASE_ANON_KEY=${SUPABASE_ANON_KEY},GMAIL_USER=${GMAIL_USER},EMAIL_FROM=ForgeCore <${GMAIL_USER}>,CORS_ALLOWED_ORIGINS=${PRODUCTION_FRONTEND_ORIGIN},RATE_LIMIT_STORE=auto,ENABLE_IN_PROCESS_OUTBOX_SWEEP=true,OTEL_SERVICE_NAME=forgecore-platform" \
  --set-secrets="SUPABASE_SERVICE_ROLE_KEY=forgecore-supabase-service-role:latest,FORGECORE_WEBHOOK_SECRET=forgecore-webhook-secret:latest,FORGECORE_ENCRYPTION_KEY=forgecore-encryption-key:latest,GMAIL_APP_PASSWORD=forgecore-gmail-app-password:latest,GEMINI_API_KEY=forgecore-gemini-api-key:latest"
```

*(Omit `GEMINI_API_KEY` from `--set-secrets` if you are deploying without live M3 AI extraction.)*

> **CORS Production Behavior:** When `NODE_ENV=production`, `src/app-server.ts` blocks wildcard (`*`) and cross-origin requests unless the origin matches `Host` / `X-Forwarded-Host`, `APP_URL`, `SHARED_APP_URL`, or explicit entries in `CORS_ALLOWED_ORIGINS`.

### Step 5.4 Configure Cloud Run Health Probes & Verify
- **Startup probe:** `GET /api/v1/health/startup`
- **Liveness probe:** `GET /api/v1/health/live`
- **Readiness probe:** `GET /api/v1/health/ready` (verifies Supabase configuration + service key alignment)

Post-deploy verification:
```bash
SERVICE_URL="$(gcloud run services describe forgecore-api --region="$REGION" --format='value(status.url)')"
curl -fsS "${SERVICE_URL}/api/v1/health/live"
curl -fsS "${SERVICE_URL}/api/v1/health/ready"
curl -fsS "${SERVICE_URL}/api/v1/openapi.json" | head -c 200
curl -fsS "${SERVICE_URL}/manifest.webmanifest" | head -c 200
```

---

## 6. Background Worker Service Deployment (`src/worker.ts`)

The ForgeCore worker (`src/worker.ts`) handles:
- `outbox_events` webhook dispatch with HMAC-SHA256 signing & SSRF checks (`cloud` mode only)
- `background_jobs` atomic `SKIP LOCKED` claiming, `execution_target` / `target_device_id` / `required_capabilities` routing (M4), heartbeat extension, stale-lease crash recovery, and dead-letter queue retry backoff
- Worker node heartbeats persisted to `public.worker_nodes`
- Periodic cleanup of expired `revoked_sessions` and `idempotency_keys`

### Important Cloud Run Architecture Note
`src/worker.ts` is a **pure polling daemon** that loops with `WORKER_POLL_INTERVAL_MS` (default `5000ms`) and **does not listen on an HTTP port**. Standard Cloud Run **Services** terminate containers that do not bind `0.0.0.0:$PORT`.

Deploy the worker using the **same built container image** with entrypoint override `["./node_modules/.bin/tsx", "src/worker.ts"]` on a non-HTTP container host:

#### Option A: Cloud Worker (Compute Engine VM / GKE / Nomad / Render / Fly.io)
Run **1 or more replicas** (atomic `SKIP LOCKED` job/outbox claiming prevents duplicate execution):

```bash
docker run -d --name forgecore-worker --restart=unless-stopped \
  -e NODE_ENV=production \
  -e LOG_LEVEL=info \
  -e SUPABASE_URL="$SUPABASE_URL" \
  -e SUPABASE_ANON_KEY="$SUPABASE_ANON_KEY" \
  -e SUPABASE_SERVICE_ROLE_KEY="$SUPABASE_SERVICE_ROLE_KEY" \
  -e FORGECORE_WEBHOOK_SECRET="$FORGECORE_WEBHOOK_SECRET" \
  -e FORGECORE_ENCRYPTION_KEY="$FORGECORE_ENCRYPTION_KEY" \
  -e GMAIL_USER="$GMAIL_USER" \
  -e GMAIL_APP_PASSWORD="$GMAIL_APP_PASSWORD" \
  -e WORKER_ID="worker-prod-1" \
  -e WORKER_MODE="cloud" \
  -e WORKER_CAPABILITIES="outbox,jobs" \
  -e WORKER_POLL_INTERVAL_MS=5000 \
  -e WORKER_LEASE_SECONDS=30 \
  -e WORKER_MAX_ATTEMPTS=5 \
  "$IMAGE" \
  ./node_modules/.bin/tsx src/worker.ts
```

When deploying dedicated workers, set `ENABLE_IN_PROCESS_OUTBOX_SWEEP=false` on the Web/API service.

#### Option B: Local Device Worker (Optional M4 Targeted Routing)
To process jobs routed to `execution_target=local` for a specific paired device, run `src/worker.ts` on that device with `WORKER_MODE=local`, `WORKER_DEVICE_ID=<paired-device-id>`, and matching `WORKER_CAPABILITIES` (e.g., `jobs,local_fs`). Local workers skip global outbox dispatch.

#### Option C: Local / Single-Host Docker Compose
`docker-compose.yml` runs the `worker` service alongside `api` using `command: ["./node_modules/.bin/tsx", "src/worker.ts"]`.

---

## 7. Backups, Restore & Rollback Procedures

- **Matching PostgreSQL Client Version**: `scripts/db-backup.sh`, `scripts/db-restore.sh`, `scripts/db-backup.ps1`, and `scripts/db-restore.ps1` detect the target server's major version (`server_version_num / 10000`) and fail fast if the client major version is newer than the server (preventing errors such as PostgreSQL 18 `SET transaction_timeout = 0;` failing on PostgreSQL 16). The Linux/macOS `.sh` scripts also automatically prefer `/usr/lib/postgresql/<major>/bin/{pg_dump,pg_restore}`.
- **Scheduled Backups**: Schedule `scripts/db-backup.sh "$DATABASE_URL" /var/backups/forgecore` via cron / Cloud Scheduler + GCS upload (`pg_dump --format=custom --no-owner --no-acl`).
- **Restore Drill**: Restore into a clean staging DB (or overwrite an existing populated DB) with `scripts/db-restore.sh <file.dump> "$STAGING_DATABASE_URL"`. The script enforces `--exit-on-error` and adds `--clean --if-exists` only when target objects already exist. Verify `public.schema_migrations` (`>= 17`), `public.permissions` (`>= 23` global), `public.organizations`, `pg_policies` (including `org_memberships_tenant_select` containing `auth.uid()`), `pg_constraint`, and `public.audit_logs`.
- **Migration Rollback**: Each migration `001`–`017` has a matching `.down.sql` file executed via `npm run db:rollback` (always take a `pg_dump` backup first; never run rollback tests against production).
- **Cloud Run Rollback**: Route 100% traffic to the previous healthy revision:
  ```bash
  gcloud run services update-traffic forgecore-api --region="$REGION" --to-revisions=<PREVIOUS_REVISION>=100
  ```

---

## 8. Out of Scope / Deferred Capabilities

This deployment covers the **web/PWA, API, Supabase PostgreSQL (`001`–`017`), and worker runtime** only. Native Android (Kotlin), Windows/Ubuntu desktop installers (Tauri/AppImage), and LAN-only multi-PC compute pooling / external ComfyUI adapters remain deferred to future phases.
