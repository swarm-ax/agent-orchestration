---
bump: patch
---

- `orch mcp` now starts the MCP server from the CLI (`#602` M3). It sends queries and idempotency-keyed mutations to the running daemon and falls back to the Python bridge, restarts each request in a fresh child after a skill update (`VERSION_SKEW`) while telling legacy clients `tools/list_changed`, and is checked against the 2025-11-25 and 2026-07-28 MCP SDK clients over stdio.
