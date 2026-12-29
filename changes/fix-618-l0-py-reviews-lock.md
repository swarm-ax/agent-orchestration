---
bump: patch
---

- `land-check` and `review-round` reload a changed ledger outside the reviews lock, so agents no longer queue behind a full ledger rescan.
- A wait on a landing or reviews lock backs off with jitter and ends after 60 s with an action line instead of polling forever.
