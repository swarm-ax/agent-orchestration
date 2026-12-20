---
bump: minor
---

- Add a 3-lane command classifier (`engine/src/daemon-lanes.ts`) routing fast queries to Lane 0, fast local mutations to Lane 1 (preserving single-writer group commit), and slow/network/subprocess commands (`land-check`, `probe`, `retro-check`, `worktrees`, `prod-check`, `tick`, `correct-identity`, `board --reconcile`/`--forge-repo`, and `review-round` with git/forge flags) to Lane 2, splitting batches that include Lane 2 items while preserving raw JSON-RPC `"id"`s, ordering, and notification semantics.
- Add a bounded, lazily spawned async Lane 2 worker pool (`engine/src/daemon-pool.ts`) configurable via `AO_LANE2_MAX_WORKERS` (default `2`, range `1..16`) and `AO_LANE2_TIMEOUT_MS` (default `30000`, range `1000..300000`) with per-request cancellation/timeout process-group termination, bounded queue backpressure (`-32000 Server busy`), durable-mode forwarding, and clean `SIGTERM` shutdown, plus `lane2_workers` on `daemon.health`.
