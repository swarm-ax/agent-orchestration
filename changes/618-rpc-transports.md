---
bump: patch
---
- Opt into TypeScript for daemon RPC with `AO_DAEMON_BACKEND=ts` and for direct RPC, MCP and pipe steps with `AO_ENGINE=ts`. Python remains the default and handles calls deferred before effects when available. Part of #618.
