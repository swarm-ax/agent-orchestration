---
bump: minor
---

- **`orch worktrees` retires through `swarmready` (G10-c, #618):** it is now an engine-only command (no Python fallback), accepts `--path`, and keeps every checkout when the engine or `swarmready` is missing or fails. Under `retire: auto`, `land-check` retires the merged branch's checkout with an installed `swarmready` only, never downloading one or failing the landing.
