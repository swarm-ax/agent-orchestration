---
bump: patch
---

- Resolve the installed skill directory from `AO_SKILL_DIR` first when it is a valid absolute directory containing `SKILL.md`, falling back to `AO_PYTHON_CLI` and then the module tree; invalid `AO_SKILL_DIR` values are treated as unset for parity with base behavior across CLI, RPC, daemon, and MCP transports.
- Export `AO_SKILL_DIR` from `orch-launcher.sh`, allow it in board/tick/backlog steering filters, preserve `"unknown"` receipts when `SKILL.md` lacks a version in `scope`, fall back to CLI/module version in `board`, and thread request `env` through `skillFile` so RPC/daemon/MCP honor a valid client `AO_SKILL_DIR`.
