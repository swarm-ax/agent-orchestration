---
bump: patch
---

- Skip retries and backoff for obsolete live land-queue batches. Keep a batch held while its recorded run can still publish, then replan from the remaining queued heads.
