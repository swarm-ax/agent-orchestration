---
bump: minor
---

- Add persistent read-only `index-store` ledger RPC sessions (`daemon.ledger.ref`, `daemon.ledger.usage`, `daemon.ledger.close`) mounted in `orchd` with bounded LRU eviction, idle/shutdown handle cleanup, tail-replay parity, strict param validation, `AO_LEDGER_INDEX=0` / `AO_NO_DAEMON=1` disablement, and zero-`fsync` immutable SQLite reads (#601, #621).
- Reuse `daemon.ledger.*` from `orch_projection.py` over the existing UDS socket with transparent fail-open fallback to the subprocess/JSONL path (`WRITES_ENABLED` remains `False`).
