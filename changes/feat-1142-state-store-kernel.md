---
bump: minor
---

- Add standalone durable SQLite WAL transactional state-store kernel under `engine/src/state-store/` (`PRAGMA synchronous=NORMAL`, `busy_timeout`, `foreign_keys=ON`, depth-1 `BEGIN IMMEDIATE` writer transactions, and read-only MVCC reader handles) with `idempotency_receipts`, `pending_gates`, `active_slots`, `provider_runtime_state`, `evidence_outbox`, `selection_rollup`, `backlog_events`, and `rollup_cursors` tables and unit tests (`Part of #1142`).
