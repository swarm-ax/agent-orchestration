---
bump: patch
---

- Match Python's 60-second review-lock timeout per acquisition when recording a native scope receipt.
- Keep ledger writes on their separate timeout and honor the existing review-lock environment override.
