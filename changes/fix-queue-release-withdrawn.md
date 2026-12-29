---
bump: patch
---

- Skip retries and backoff for a live land-queue batch with no member still queued. Cancel its run, keep the batch until that run completes, then release it.
