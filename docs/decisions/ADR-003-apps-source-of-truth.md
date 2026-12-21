# ADR-003: Runtime Source of Truth (src/ and apps/) vs Workspace Packages (packages/)

- **Status**: Accepted
- **Date**: 2026-12-16
- **Context**: The repository contains `server.ts` and `src/` (including `src/core/*`, `src/packages/*`, `src/views/*`), `apps/*` (`apps/leadflow`, `apps/hrflow`, `apps/artcraft`), and top-level `packages/*` workspaces. Previously, OpenAPI specs were duplicated in `packages/contracts/src/openapi.ts` and `src/core/openapi.ts`, creating drift risk, and documentation implied all runtime logic lived inside `packages/*`.
- **Decision**:
  1. **`server.ts`, `src/`, and `apps/*` are the live runtime source of truth**:
     - `server.ts` + `src/app-server.ts` + `src/core/*` execute the production API, RBAC, tenancy, outbox, sync/device pairing, AI extraction/review, email, and worker (`src/worker.ts`).
     - `apps/leadflow/src/index.ts`, `apps/hrflow/src/index.ts`, and `apps/artcraft/src/index.ts` are imported directly at runtime by `src/core/bootstrap.ts` and `src/core/router.ts` as the single source of truth for domain permissions and state-transition rules (`422 INVALID_TRANSITION`).
     - `src/core/openapi.ts` is the single OpenAPI 3.1 specification source of truth (duplicate `packages/contracts/src/openapi.ts` was removed).
     - `src/packages/*` holds the active React App Shell, UI primitives, and API client consumed by `src/App.tsx` and views.
  2. **Root `packages/*` remain decoupled architectural contract & reference libraries**:
     - `packages/*` (e.g., `config`, `tenancy`, `authorization`, `events`, `jobs`, `integrations`, `notifications`, `contracts`, `module-sdk`) define reusable interfaces and standalone implementations verified by `tests/acceptance.test.ts` to ensure zero cross-domain or package-to-app dependency leakage.
     - Root `packages/notifications` and `packages/contracts` remain aligned with runtime rules (e.g., `'in-app' | 'email'` channels only, no stale OpenAPI copy).
- **Consequences**:
  - Engineers modifying runtime behavior, endpoints, permissions, or UI must edit `src/` and `apps/*`.
  - Automated parity tests verify 1:1 agreement between Express routes (`src/app-server.ts`, `src/core/router.ts`) and `src/core/openapi.ts`, and `tests/acceptance.test.ts` enforces strict package-vs-app import boundaries.
