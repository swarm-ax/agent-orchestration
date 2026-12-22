---
bump: patch
---

- `BatchObserver.observe` takes an optional `deadline` signal (`#607`). Each answered ref is the newest observation known when the answer is built (the call's own read, a concurrent read, or the cache), marked by its age at that moment: fresh under 30 s, `stale` under 330 s, otherwise missing. When a board read cannot finish for the caller (the forge fails, or the caller's deadline expires), the board answers what it knows by that rule; a ref the forge reports deleted is missing. A land-check never gets a partial answer: it rejects with the forge error or the deadline's reason, also when the deadline expires after its read but before it answers. A caller's own `signal` rejects with its reason itself, whatever its type, on every path and in every mode. At the deadline, a read still queued behind a forge retry-after is never sent, and an in-flight read that no other caller waits for is aborted.
