---
bump: patch
---

- Answer recorded fast service tiers in `history` and `history --usage` using the effective catalog once (after policy precedence) and a single `tryLockDb` probe (Supersedes #3652, Part of #618).
