---
bump: patch
---

- `orchd` reads socket requests and worker replies from `data` events instead of async iterators. Unread lines are bounded at 64 lines or 256 KiB, stream errors reach pending readers, and a peer that leaves before the oversize reply no longer stops the daemon. The Python serve worker reuses `gettext` catalog lookups per caller locale. On the same host, persistent-socket query p50 drops from 0.31 ms to 0.23 ms idle, and from 0.52–0.54 ms to 0.40–0.41 ms under CPU load. Add `engine/tooling/daemon-perf-bench.ts` (`node tooling/daemon-perf-bench.ts [--rounds N] [--uds-only] [--check]`), which measures the `#621` acceptance metrics on an isolated temporary `HOME`: persistent and fresh-connection UDS latency, the durable 128-writer burst (raw, the daemon overhead over a direct worker series against `max(150 ms, 10 × host fsync pair)`, and the ratio to that series), and `orchd` `RssAnon` with 300 HTTP sessions (refs `#621`, `#601`).
