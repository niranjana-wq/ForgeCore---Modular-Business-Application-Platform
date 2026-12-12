# Implementation planning protocol
Before each phase, copy the template below into plans/phase-N-rev-M.md. Do not begin coding until the owner explicitly approves that revision. Status flow: DRAFT → REQUIREMENTS CONFIRMED → PLAN APPROVED → IMPLEMENTING → REVIEW → ACCEPTED. Rejected or changed plans return to DRAFT.

## Plan template
- Phase / revision / date / status:
- Requirement IDs and owner confirmations:
- Current repository state and evidence:
- Objective, deliverables, exclusions:
- Alternatives considered and recommended approach:
- Architecture and data/API changes:
- Ordered tasks and files to create/change:
- Dependencies, versions, license review and cost:
- Platform compatibility and hardware assumptions:
- Security/privacy, migration and rollback:
- Test commands and acceptance matrix (Ubuntu, Windows, Android, Web as applicable):
- Risks, blockers, estimates and unresolved questions:
- Approval request: “Do you approve phase N, revision M, with this scope?”
- Approval evidence (leave blank until received):

## Execution approach after approval
Create a branch, establish reproducible builds, implement contracts and tests, then a thin vertical feature from UI to storage. Use adapters for native functions and compute providers. Add migrations with rollback/backup. Run unit, integration, end-to-end and platform tests. Report changed files, commands, actual outcomes, deviations, costs and remaining work. Ask for acceptance; do not auto-start next phase.

## Proposed first plan (not approved)
Phase 0: inventory hardware and target versions; compare frameworks on modularity, licensing, footprint and offline support; inspect ArtCraft upstream; define module manifest, API, job and sync contracts; propose minimal login/task vertical slice and UI tokens. No code or installs until the owner approves a specific prototype plan.
