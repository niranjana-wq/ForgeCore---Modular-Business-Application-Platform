# Proposed boilerplate and technical structure
Architecture candidate: React/TypeScript shared UI, Tauri 2 desktop and potentially Android with native Kotlin adapters, PWA web, FastAPI backend, PostgreSQL, SQLite/IndexedDB offline, Rust/Python worker. Compare against Frappe and alternative mobile frameworks before approval. Start as a modular monolith with separate worker process; avoid unnecessary microservices.

```text
apps/{desktop,android,web}/
packages/{ui,design-tokens,api-client,module-sdk,contracts}/
core/{auth,tenancy,permissions,registry,workflow,audit,files}/
modules/{tasks,attendance,crm,inventory,creative-studio}/
domain-packs/{service,textile}/
engines/{ai,compute,sync}/
workers/{local,cloud}/
integrations/{artcraft,ollama,ocr,voice}/
platform/{linux,windows,android,browser}/
deployment/{local,cloud}/
installers/{ubuntu,windows,android}/
tests/{unit,integration,e2e,platform}/
plans/
docs/
```
Module manifest: id, version, core compatibility, dependencies, capabilities, permissions, routes, schema migrations, settings, platform support and license. Core owns lifecycle and authorization; module owns business entities and workflows. No direct cross-module database writes; use versioned service interfaces/events. Disabling preserves data; uninstall and destructive migration require explicit confirmation. Untrusted third-party executable modules require isolation and review; do not claim sandboxing without tests.
API: versioned REST and optional WebSocket events; tenant-scoped server authorization, stable IDs, pagination, idempotency keys. Sync: authoritative server per workspace, local outbox, revision checks, tombstones, conflict review; no blind last-write-wins for finance/stock/attendance. Secure pairing, revocable device credentials, TLS; no public unauthenticated worker ports.
Job contract: job ID, tenant, type, input references, policy, capability requirements, status, attempts, lease, result and audit. Workers advertise capabilities, claim jobs with lease, heartbeat, retry safely and respect resource budgets. Cloud upload requires policy permission; secrets stay in secure storage. Use deterministic code for calculations.
The folder scaffold contains placeholders only. No framework or dependency is installed. Actual build files must be created after plan approval.
