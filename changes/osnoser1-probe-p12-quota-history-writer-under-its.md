---
bump: patch
---

- The TypeScript quota history writer checks ledger layout and host identity before publication, then compares the latest samples and rotates numbered archives under the writer lock.
