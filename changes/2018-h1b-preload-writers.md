---
bump: patch
---
- Preload `LedgerSnapshot` outside `reviews.lock.sqlite` and validate the lock-entry delta fail-closed via `refresh_locked_scope(core, inv)` and `LedgerSnapshot.advance_if_unaffected(store, inv)` in `review-round` and `select` (also preloading ranking history and identity projection bundle outside the lock, and reloading `select` on active-cooldown foreign `complete` ok/rework or capability-evidence `failure`/`friction`/`dispatch-check` rows).
