---
bump: patch
---

- Without Python (`allowPython: false`), an identity check the engine cannot prove in `land-check`, `review-round`, `select` or `dispatch-check` now exits 3 with one `action:` line and writes nothing: a local plan to pass with `--plan-ref`, `preferences.review.repo_transfers` to move to `preferences.ledger.repo_aliases`, or a repository name or fresh review to supply. Identity-correction rows are passed over, as are a named project's own plain `implementation` and `select` rows. With Python allowed nothing changes (#618).
