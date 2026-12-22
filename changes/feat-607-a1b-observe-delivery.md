---
bump: patch
---

- `BatchObserver.observe` takes an optional `deadline` signal (`#607`). When a board read cannot finish for the caller (the forge fails, or the caller's deadline expires), the board answers what it has: fresh cache, then aged cache marked `stale`, and only refs without either come back missing. This also covers a deadline with no earlier forge error. A land-check never gets a partial answer: it rejects with the forge error or the deadline's reason. A caller's own `signal` still rejects with its own reason in every mode. At the deadline, a read still queued behind a forge retry-after is never sent, and an in-flight read that no other caller waits for is aborted.
