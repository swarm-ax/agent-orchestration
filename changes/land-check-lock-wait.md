---
bump: patch
---

- Give `enqueue` up to 900 s for its `land-check`, waiting for the review ledger lock up to 840 s unless `AO_REVIEWS_LOCK_TIMEOUT_MS` is set, and print the retry command when it still times out.
