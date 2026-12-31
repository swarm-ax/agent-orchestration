---
bump: minor
---

- **`orch queue-watch` (first part):** a native, session-independent watch of queued pull requests. `queue-watch add` registers one and `queue-watch serve` records closed, moved-head and dequeued ones in an outbox. It reads GitHub through `gh api` with gh's own login, never a token of its own. It installs nothing and notifies no thread yet: keep using `wait`.
