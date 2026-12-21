---
bump: patch
---

- `orch mcp` tools are also served over stateless MCP 2026-07-28 Streamable HTTP (`#624`): the daemon's loopback `POST /mcp` answers requests that carry an `Mcp-Method` header with the same four tools as stdio, checks `Mcp-Method`, `Mcp-Name` and `MCP-Protocol-Version` against the body (`400`, code `-32020`), answers `401` without a bearer and `403` for a foreign `Host` or `Origin`. `AO_MCP_TRANSPORT=stdio` turns the route off.
