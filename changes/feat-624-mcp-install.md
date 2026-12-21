---
bump: minor
---

- `orch mcp --install --transport http --harness claude|codex [--dry-run]` registers the daemon's MCP HTTP route in the harness's user-level config (`#624`): Claude Code gets an `http` entry in `~/.claude.json` whose `headersHelper` runs the new `orch mcp --token-helper headers`, and Codex gets a `[mcp_servers.<name>]` table in `~/.codex/config.toml` with `bearer_token_env_var = "AO_MCP_BEARER"` (the installer prints the `export` line). The bearer is never written. A target inside a git worktree or tracked by git (also through a symlink) is refused, `--dry-run` prints the diff and writes nothing, and a re-run reports `unchanged`. Stdio registration and `AO_MCP_TRANSPORT=stdio` are unchanged.
- A `subscriptions/listen` client that disconnects before a scheduled flush no longer re-arms the idle timer.
