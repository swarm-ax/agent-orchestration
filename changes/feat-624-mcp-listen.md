---
bump: patch
---

- The daemon's MCP 2026-07-28 HTTP route serves `subscriptions/listen` (`#624`): a listen request naming up to 64 of `orch://plans/{repo}/{slug}`, `orch://fleet/exceptions`, `orch://leases/{repo}` and `orch://gates/{repo}/{ref}` gets an SSE stream of `notifications/resources/updated` invalidations (URI plus `_meta["orch/seq"]`, never a body) for each committed write to that repo; the fleet URI follows every write. Bursts and slow readers coalesce to one pending invalidation per URI. A stream silent for `AO_MCP_LISTEN_IDLE_SECONDS` (default 14400) ends gracefully, and past `AO_MCP_MAX_LISTENERS` (default 1024) open streams a new listen answers `429`.
