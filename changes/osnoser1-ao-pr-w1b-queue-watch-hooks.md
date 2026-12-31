---
bump: patch
---

- **Land queue and `queue-watch`:** where the `queue-watch` service runs, `enqueue` and `wait` register the pull request for the calling T3 thread and `withdraw` drops that thread's own watch. Without the service or a thread nothing changes, and `enqueue` still suggests `wait`.
