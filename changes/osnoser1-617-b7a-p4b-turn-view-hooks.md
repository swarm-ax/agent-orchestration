---
bump: patch
---

- The engine now ports `review-round`'s turn and view hooks (`review_context`/`_review_history_context`, `_review_author_runs`, `validate_review_evidence`, `checkout_identity` with `repo_name_log` and a reusable per-commit policy reader, and `ref_rows`) with silent defer guards before any write or output for `--adjudicate`, `--merge-from`, and dirty first-round manifests; nothing routes to them yet (Part of #617).
