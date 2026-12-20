---
bump: minor
---

- Unlock live `pipe` DAG execution and add `pipe batch` JSONL stop-on-first-hold batching (#605), preserving primitive `orch.py` exit codes and `action:` lines, supporting `StateStore` idempotency-key replay, and honoring `--dry-run` and `AO_PIPE=0`.
