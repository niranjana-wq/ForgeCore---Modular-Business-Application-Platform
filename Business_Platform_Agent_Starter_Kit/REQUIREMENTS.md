# Requirements and confirmation gate
Owner-stated direction: Ubuntu, Windows, Android, Web; reusable modular base; local and cloud processing; ArtCraft; free-first; approval before implementation. Detailed choices below are proposals, not approved.

| ID | Requirement | Proposed acceptance |
|---|---|---|
| R01 | Shared domain-neutral core | Two unrelated domain modules run without core changes |
| R02 | Four clients | Login, dashboard and sample module tested on each |
| R03 | Module lifecycle | Install, enable, disable, upgrade; preserve data and check dependencies |
| R04 | Security | Tenant isolation, role checks on server, audit, protected secrets |
| R05 | Work management | Tasks, attendance, plans, approvals and configurable forms |
| R06 | AI inbox | Photo/file/voice to reviewed draft; source and audit retained |
| R07 | Hybrid compute | Local and cloud worker adapters, queue, cancel/retry, explicit policy |
| R08 | Multi-connect | Authorized devices share records; offline edits sync without duplicates |
| R09 | Creative | ArtCraft adapter feasibility and asset linkage |
| R10 | Free-first | Local workflow without paid API; budget controls |
| R11 | Data ownership | Export, backup and tested restore |
| R12 | Accessibility | Keyboard navigation, readable contrast, responsive layouts |

## Ask owner before implementation
Confirm or revise R01–R12. Ask: target Ubuntu/Windows versions and Android minimum version? Existing hardware and expected users? First two demo domains? Local LAN only or remote access too? Offline scope and conflict policy? Tamil/English requirements? Open-source or proprietary distribution? Framework choice after prototype? Cloud providers, privacy and spending limits? Attendance method and retention? ArtCraft integration depth? Branding and theme? Distribution method? Which phase should start and what is excluded?
Record answers and unresolved items in DECISIONS.md. Ask only relevant questions for the current gate; do not silently invent answers. Security, licensing and platform compatibility are release blockers.
