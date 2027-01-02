---
bump: patch
---

- Native `scope` now checks the ancestry of reviewed local plans before it takes the reviews lock.
- If a locked recheck needs ancestry, `scope` leaves the admission decision to Python without writing a receipt.
