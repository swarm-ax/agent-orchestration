---
bump: patch
---

- `daemon.fleet.reconcile` (`#607`) now cancels at its deadline: a read still queued behind a forge retry-after leaves the queue and is never sent, and an in-flight read that no other caller waits for is aborted. Reads another caller still waits for keep running. Calls that share one forge request adjust a repository's capacity slots once, not once per caller. A rate limit answered from aged cache still halves the slots. When a forge read fails in board mode, refs with aged cache are answered `stale` and only the refs without cache come back missing, instead of the whole batch.
