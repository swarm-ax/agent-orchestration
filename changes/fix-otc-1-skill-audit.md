---
bump: patch
---

- Classify child-completion notices (finished child, failure, `ESCALATE`, quota) as `interrupt` handled in the same turn, and keep small diffs or single cheap checks (~1k tokens) inline while offloading multi-file/multi-thread or large read-only audits.
