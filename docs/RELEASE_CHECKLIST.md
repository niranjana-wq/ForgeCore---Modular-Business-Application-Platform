# ForgeCore Phase 1 Release Checklist & Scope

## Verified Capabilities
- **Packages & Boundaries**: `@forgecore/{config,contracts,auth,tenancy,authorization,audit,events,jobs,notifications,integrations,module-sdk,ui,app-shell,api-client}` separated from `@forgecore/app-leadflow` and `@forgecore/app-hrflow` with automated boundary tests.
- **Security & Secrets**: `.env.example` scrubbed, `.gitignore` enforced, `helmet` + strict `cors` + rate limiting + SSRF protection + HMAC-SHA256 webhook signing + AES-256-GCM credential encryption + session revocation.
- **Database & RLS**: Upgrade/rollback migrations `001`–`006`, `audit_logs` immutability trigger, and PostgreSQL RLS hardening policies.
- **Worker & Outbox**: PostgreSQL-backed outbox & worker (`src/worker.ts` + 30s API sweep fallback) with at-least-once delivery, idempotent consumer deduplication, bounded exponential backoff, and dead-letter replay. (Redis is intentionally omitted from this Phase 1 setup.)
- **Email & Observability**: Resend HTTPS API (with automatic unverified public-domain fallback) + Gmail/custom SMTP (`nodemailer`), structured JSON logs, health/readiness probes, and `/api/v1/metrics` telemetry.
- **Backup & Restore**: `scripts/db-backup.sh` / `scripts/db-restore.sh` (POSIX) and `scripts/db-backup.ps1` / `scripts/db-restore.ps1` (Windows) using `pg_dump` / `pg_restore`. Store backups in encrypted off-host storage with 30-day retention; database owner/platform operator owns restore verification.

## Explicitly Deferred (Phase 2+)
- Android application & Kotlin native adapters
- Windows / Ubuntu desktop installers (Tauri / AppImage)
- Multi-device offline synchronization & conflict resolution
- OCR, voice transcription, AI structured extraction, and local/cloud AI worker routing
- Creative Studio / ArtCraft integration and multi-PC job pooling
