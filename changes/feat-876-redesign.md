---
bump: patch
---

- Treat non-blocking merge-resolution reviews (`follow-up` and `accepted-risk` under landing policy) as merge evidence across merge-chain checks, resolution range validation, and landing recovery while rejecting blocking, policy-blocked, unvalidated, and malformed merge-resolution rows (#876, #1342).
- Emit missing merge-resolution review steps in `land-check` recovery actions and `--plan` output using the same helper as `review-round`, so following printed actions reaches `action: land now` without looping (#876).
