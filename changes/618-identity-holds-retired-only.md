---
bump: patch
---

- Without Python, the engine holds (`action: hold …`, exit 3) only for retired features: `preferences.review.repo_transfers` and identity corrections. A route it has not ported now defers instead of posing as a hold (Part of #617, #618).
- A second `review-round` on the same non-GitHub forge ref is recorded natively instead of being refused (Part of #618).
