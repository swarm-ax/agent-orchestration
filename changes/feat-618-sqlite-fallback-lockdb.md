---
bump: patch
---

- Add SQLite `< 3.51.3` safe `DELETE+OFF` fallback to `engine/src/projection/sqlite.ts` (`Part of #618`): replace the hard throw in `openProjection` with version-gated selection (`>= 3.51.3` keeps `WAL` + `synchronous=OFF` + `busy_timeout=0`, `< 3.51.3` falls back to `DELETE` + `synchronous=OFF` + `busy_timeout=0`), and export `openProjectionWithMode`, `JournalMode`, `OpenProjectionOptions`, and `ProjectionConnection` so callers know the active journal mode.
- Export `acquireLockDb` (with `LockDbOptions` and `LockDbHandle`, re-exported from `src/index-store/entry.ts`) from `engine/src/index-store/locks.ts` with atomic `O_CREAT | O_EXCL | O_NOFOLLOW` `0o600` creation, sidecar safety checks, `PRAGMA busy_timeout=0`, `BEGIN IMMEDIATE`, optional `journalMode: "delete"` for cross-runtime Python `3.46.1` sharing, optional bounded retry via `limit`, and idempotent `release()`, keeping `locked()` compatible with all existing callers.
