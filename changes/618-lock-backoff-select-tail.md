---
bump: patch
---

- `select` waits for a busy reviews lock with a short jittered backoff and at most 30 s in all, over up to 3 attempts. When the wait runs out it exits 1 with one `action:` line and writes nothing, instead of handing the call to Python and lengthening the queue. A tracked implementer pick no longer starts over because of an unrelated ledger row, such as a usage sample or another item's round (#618).
