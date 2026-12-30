---
bump: patch
---

- Match Python's `orch_scope._scope_receipts()` and `orch_review_policy._review_options()` during final-review `select` correction checks: ignore foreign-row `ref_shadow` and `scope` fields, let `elsewhere()` classify `ref_identity`, and allow non-boolean `block_other_in_delta` values instead of deferring with `final review correction policy`.
