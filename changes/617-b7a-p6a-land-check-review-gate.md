---
bump: patch
---

- Port B7a P6a of the `land-check` review gate to the TypeScript engine (`#617`): `_landing_rows`, `_review_decisions`, `ready_reviews`/`_budget_ready`, `_hold_review_findings`, `pending_verification` with rule `#1769` (a clean cross-family full review with no `UNEXECUTED` on the exact landing range clears prior verification gaps, while a short `--base` SHA never matches), `valid_waiver`/`applicable_approvals`, and `#1716 v2` linked-issue findings (`linked`/`foreign`, where an eligible `--resolves` clears a finding), with silent `Defer` before any write, lockfile, or output on unsupported shapes.
