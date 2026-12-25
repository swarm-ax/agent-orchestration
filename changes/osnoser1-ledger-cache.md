---
bump: minor
---

- Add `engine/src/host/ledger-cache.ts` (exported via `engine/src/host/entry.ts`) providing immutable `.archive-*` ledger summary caching under `$XDG_CACHE_HOME/agent-orchestration/ledger-summary/` with explicit read-without-write loading, atomic `0600` persistence, anchor-hash and stat-key invalidation, and direct-read fallback on missing, corrupt, truncated, stale, or unwritable caches (slice S2, Part of #618).
