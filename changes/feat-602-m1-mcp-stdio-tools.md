---
bump: patch
---

- `node engine/src/mcp/entry.ts` serves four coarse MCP tools over stdio (`orch_query`, `orch_step`, `orch_mutate`, `orch_batch`) with the top 13 commands inline, about 1k tokens of `tools/list`, and both the 2025-11-25 and 2026-07-28 protocols (`#602` M1). Calls run through the existing Python dispatcher, so results match the CLI. `AO_MCP=0` lists no tools, `AO_MCP_BYTE_BUDGET` and `AO_MCP_CALL_TIMEOUT_MS` bound each result and call, and nothing registers the server yet.
