---
bump: patch
---

- The MCP server adds `orch_query op=describe` (typed schema for any command), `orch://guides/{topic}` resources and `op=guide` (the same judgment references on demand), and byte-budgeted results (`#602` M2). A stream past `AO_MCP_BYTE_BUDGET` is stored by SHA-256 under `AO_MCP_OUTPUT_DIR` (mode 0700/0600) and read back verified through `op=output` in pages or as an errors or summary view.
