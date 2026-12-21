---
bump: patch
---

- `board --reconcile` (and the board's plan-refresh check) asks a running daemon's `daemon.fleet.reconcile` for the refs its local forge cache cannot answer fresh, so a large fleet no longer waits on one `gh` query per repository (`#607`). Daemon answers are used for this board only and are not written to the forge cache. Refs the daemon reports missing, stale or expired, an answer whose `stale` field is not exactly `false`, a `fallback` answer, and any daemon error or timeout fall back to the existing `gh` path with the same output. When the board cannot tell how old its clock reading is, it skips the daemon and uses `gh`. `AO_NO_DAEMON=1` or `AO_FLEET_OBSERVER=off` turns the daemon path off; `AO_FLEET_RECONCILE_TIMEOUT_MS` (default 4000, 100–60000; any other value uses the default) bounds the wait. `land-check`, the backlog and `plan sync` keep reading the forge directly.
