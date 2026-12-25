---
bump: patch
---

- Create a missing `host-id` and missing ledger parent folders natively in the TypeScript engine (Part of `#618`).
- Create `${XDG_STATE_HOME:-~/.local/state}/agent-orchestration/host-id` with Python's 32-hex format, `0o600` mode, `0o700` leaf directory mode (`0o777 & ~umask` for intermediate ancestors), and exclusive `flock` on `host-id.lock`, lazily right before writing the ledger row so deferrals create nothing.
- Create missing ledger parent folders with `0o777 & ~umask` only on calls the engine answers, in `ledger/store.ts`, `ledger/log-assets.ts`, and `ops/usage-store.ts`.
