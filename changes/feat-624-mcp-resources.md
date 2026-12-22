---
bump: minor
---

- MCP `resources/read` now serves the listen URIs (`#624`): `orch://fleet/exceptions`, `orch://plans/{repo}/{slug}` and `orch://gates/{repo}/{ref}` return the `structuredContent` of the matching `orch_query` call (`board exceptions=true`, `plan_check`, `history --gates`) through the same kill switch, dispatcher and byte budget, so a client re-reads an invalidated URI with the standard resources API. `orch://leases/{repo}` stays listen-only until path leases ship (W3-03) and answers an error naming it. `resources/list` adds the fleet view and `resources/templates/list` the three templates; the mapping is in `engine/src/mcp/README.md`.
