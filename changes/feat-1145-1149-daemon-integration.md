---
bump: minor
---

- Give each daemon shared singleflight, burst shaping, wakeup coalescing, and ambient probe services. Report aggregate counters in daemon health and support optional persistent ETags and effort ceilings via `AO_DAEMON_STATE_STORE` (a SQLite path in a private directory).
