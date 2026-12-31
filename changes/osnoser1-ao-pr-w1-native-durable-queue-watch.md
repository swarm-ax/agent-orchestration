---
bump: minor
---

- **`orch queue-watch` (first part):** a native, session-independent watch of queued pull requests. `enqueue` and `wait` register them for the calling T3 thread, and `queue-watch serve` records closed, moved-head and dequeued ones in an outbox. It installs nothing and notifies no thread yet: keep using `wait`.
