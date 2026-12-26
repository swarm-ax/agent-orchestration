---
bump: patch
---
- Run validated Python test selectors directly in local unit shard runs and reduce the CPU contention of local test, lint, and gate fuzz workers. CI keeps its existing shard commands and concurrency.
