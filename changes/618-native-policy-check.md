---
bump: patch
---

- The native engine now reads a repository that declares an orchestration policy when a command needs no field check. It failed there (`handler failed`) and handed the call to Python (`#618`).
