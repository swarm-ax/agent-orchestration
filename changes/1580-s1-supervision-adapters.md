---
bump: patch
---

- The engine supervisor can deliver its envelope outbox with `preferences.supervision.delivery_command` (at least once, with an atomic cursor) and validates the snapshot contract of `preferences.supervision.snapshot_command`. `check` accepts both keys and `preferences.supervision.external_wait_minutes`.
