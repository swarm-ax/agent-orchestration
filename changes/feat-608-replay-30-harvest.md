---
bump: patch
---

- `retro-check` no longer raises `OverflowError` when `retro.closed_dedup_days` is huge (`#608`). The closed-duplicate window now compares seconds like the backlog window does. A 30-repository replay test pins receipt harvesting (clusters, board, backlog), one upstream issue per signature, the 5/day cap with adoption, closed-issue dedup and the privacy check.
