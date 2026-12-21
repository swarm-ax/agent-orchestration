---
bump: patch
---

- `orchd` reads socket requests and worker replies from `data` events instead of async iterators, and the Python serve worker reuses `gettext` catalog lookups per caller locale. On the same host, persistent-socket query p50 drops from 0.37 ms to 0.29 ms idle and from 0.53–0.61 ms to 0.40–0.45 ms under CPU load; p99 under load halves. Add `engine/tooling/daemon-perf-bench.ts` (`node tooling/daemon-perf-bench.ts [--rounds N] [--uds-only] [--check]`), which measures the `#621` acceptance metrics on an isolated temporary `HOME`: persistent and fresh-connection UDS latency, the durable 128-writer burst against `max(150 ms, 10 × host fsync pair)`, and `orchd` `RssAnon` with 300 HTTP sessions (refs `#621`, `#601`).
