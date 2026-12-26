---
bump: patch
---

- Keep the initial `BEGIN IMMEDIATE` transaction open through `initLockGuard` in `engine/src/index-store/locks.ts` and commit the guard schema on `release()` with `PRAGMA busy_timeout=100` and a `ROLLBACK` fallback, eliminating both the `DELETE`-mode 0-winner initialization race and the lock-drop window between `COMMIT` and `BEGIN IMMEDIATE` (Part of #2180).
- Default `acquireLockDb` to `journalMode: "delete"` across all `.lock.sqlite` files and retry `openProjectionWithMode` (`engine/src/projection/sqlite.ts`) with a fresh handle and 1–5 ms jitter within `openBusyTimeout` on `SQLITE_BUSY`/`SQLITE_LOCKED` so concurrent 0-byte `WAL` opens and `WAL` -> `DELETE` migrations do not fail or deadlock on retained `-shm`/`DMS` locks (Part of #2180).
