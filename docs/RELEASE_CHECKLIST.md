# ForgeCore Phase 1 Release Checklist & Scope

## Verified Capabilities
- **Packages & Boundaries**: `@forgecore/{config,contracts,auth,tenancy,authorization,audit,events,jobs,notifications,integrations,module-sdk,ui,app-shell,api-client}` separated from `@forgecore/app-leadflow` and `@forgecore/app-hrflow` with automated boundary tests.
- **Security & Secrets**: `.env.example` scrubbed, `.gitignore` enforced, `helmet` + strict `cors` + rate limiting + SSRF protection + HMAC-SHA256 webhook signing + AES-256-GCM credential encryption + session revocation.
- **Database & RLS**: Upgrade/rollback migrations `001`–`004`, `audit_logs` immutability trigger, and PostgreSQL RLS policies.
- **Worker & Outbox**: PostgreSQL-backed outbox & worker (`src/worker.ts`) with at-least-once delivery, idempotent consumer deduplication, bounded exponential backoff, and dead-letter replay. (Redis is intentionally omitted from this Phase 1 setup.)
- **Backup & Restore**: `scripts/db-backup.ps1` and `scripts/db-restore.ps1` using `pg_dump` / `pg_restore`. Store backups in encrypted off-host storage with 30-day retention; database owner/platform operator owns restore verification.

## Explicitly Deferred (Phase 2+)
- Android application & Kotlin native adapters
- Windows / Ubuntu desktop installers (Tauri / AppImage)
- Multi-device offline synchronization & conflict resolution
- OCR, voice transcription, AI structured extraction, and local/cloud AI worker routing
- Creative Studio / ArtCraft integration and multi-PC job pooling
