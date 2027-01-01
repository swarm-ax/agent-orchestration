---
bump: patch
---

- Answer recorded fast service tiers in `history` and `history --usage` using the effective catalog once (after policy precedence), preserving `#3647` streaming with bounded eager pruning and evicted-row deferral safety, and probing the write lock once via `tryLockDb` (Supersedes #3658, Part of #618).
