---
bump: patch
---

- The natively compiled daemon no longer fails at startup or on `subscriptions/listen` under `scriptc` 0.5.2, which rejects native emitters in `events.once` and native objects in weak collections (`#624`).
- A request that fails after its reply has started now closes that connection instead of stopping the daemon.
