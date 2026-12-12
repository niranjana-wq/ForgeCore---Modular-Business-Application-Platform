# Project phases and gates
Every phase requires a confirmed requirement set, approved implementation plan, demonstrated acceptance tests and owner acceptance before the next phase. Sequence is proposed to match the requested desktop → Android → web → multi-connect order. Shared API and early compatibility checks prevent desktop lock-in.

| Phase | Work | Exit criteria |
|---|---|---|
| 0 Discovery | Confirm requirements, licenses, hardware; compare Frappe vs custom core, Tauri vs alternatives; define API/module contracts | Owner approves architecture and scope |
| 1 Desktop | Shared UI/core, local backend, module registry, sample module, Ubuntu and Windows installers, local worker | Both OS builds launch, login, CRUD, module toggle and local job work; tests recorded |
| 2 Android | Shared API client, responsive UI, native camera/files, offline queue, secure token storage | APK tested on emulator and real device where available; capture and queued update work |
| 3 Web | Browser shell, responsive dashboards, permissions, PWA feasibility, secure deployment | Supported browsers pass login, module and workflow tests |
| 4 Multi-connect | Pair devices, LAN/remote connection, sync, conflicts, local/cloud worker routing, notifications | All four clients share authorized records; disconnect/reconnect, duplicate retry and conflict tests pass |
| 5 AI and creative | OCR, voice, structured drafts, local/cloud adapters, ArtCraft asset integration | Reviewed extraction, local-only privacy, cloud quota failure and creative adapter tests |
| 6 Reusable release | Second domain pack, SDK, docs, backup/restore, security, installers and CI | Two domains without core changes; release checklist accepted |

Do not postpone all connectivity design until phase 4: establish contracts in phase 0 and use mock/real API tests in phases 1–3. Cross-platform smoke prototypes may be proposed in phase 0, but only with approval. No dates are committed until staffing and scope are known.
