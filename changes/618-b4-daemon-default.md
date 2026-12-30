---
bump: minor
---

- Run the Node daemon, MCP server, `pipe` and direct `--rpc` in TypeScript by default, with Python for calls that defer. Set `AO_DAEMON_BACKEND=python` or `AO_ENGINE=python` to roll back. Python pins in `preferences.runtime.engine` and `preferences.runtime.slice_overrides` still apply to each call.
