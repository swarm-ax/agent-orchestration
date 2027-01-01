---
bump: patch
---

- Retry verified dependency-download network failures in the land queue without splitting the batch.
- Make the merged-result pump test wait for its background writer to fill the output tail before the check exits.
