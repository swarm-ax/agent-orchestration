---
bump: patch
---

- Prepare ordered ledger batches for single and split layouts. Ordered reviews now wait for admission and destination checks under the writer lock before creating a missing host ID.
