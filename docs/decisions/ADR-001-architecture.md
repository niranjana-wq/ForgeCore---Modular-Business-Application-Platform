# ADR-001: Modular Monolith in TypeScript Workspaces

- **Status**: Accepted (Option A)
- **Context**: The ForgeCore PRD/SAD specifies a modular monolith with strict package boundaries, multi-tenant isolation, and independent domain applications (LeadFlow, HRFlow). The existing repository is implemented in TypeScript (Express 5 + React 19 + Vite 6 + Supabase/PostgreSQL).
- **Decision**: Preserve and harden the TypeScript stack as an npm workspace monorepo (`packages/*` and `apps/*`) with PostgreSQL migrations + RLS, an independent Node/TS worker (`src/worker.ts`), OpenAPI 3.1 contracts, and Vitest/Node test suites.
- **Consequences**: Preserves all existing passing functionality while enforcing strict compile-time and test-time boundaries between ForgeCore core packages and independent domain apps.
