---
bump: patch
---

- `tick` now accepts and emits valid UTF-8 in `.conversations.tick.json` (rejecting only lone surrogates), releases the claim lock and defers cleanly if an unmodelled-but-valid claim state shape appears inside the lock before the write, and exits 1 without overwriting on corrupt or unreadable claim JSON.
- `tick` releases `.conversations.tick.json.lock.sqlite` before the best-effort `stalled-tick` ledger append so contention on the ledger lock does not block sibling `tick` calls.
