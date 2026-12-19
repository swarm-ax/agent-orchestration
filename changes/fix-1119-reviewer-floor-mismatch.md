---
bump: patch
---
- Persist the task complexity and risk from `select --role reviewer` (including untracked runs via `select-floor`) and read that reviewer tier in `land-check`, `orch_review_cap`, and range-diff checks so below-tier authors (`claude-opus-5-5@medium` on `hard`/`high`, `claude-sonnet-5-5@xhigh` on `standard`/`high`) no longer deadlock between `select` and `land-check`; fall back to the author model's best non-emergency score on legacy rows without recorded selection tier.
- Reject same-model `review-round` submissions whose `--run-id` matches the calling harness thread ID (`_harness_thread_id`), include `--base`/`--head` and quota-recovery guidance in strict-mode `land-check` holds when other families are exhausted, and document exact-ID matching for same-model fresh-context eligibility in `references/review.md`.
