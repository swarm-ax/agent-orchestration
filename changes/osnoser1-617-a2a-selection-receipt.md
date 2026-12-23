---
bump: patch
---

- The engine gains a read-only port of the receipt a review round's `--selection` names, `loadSelection` (`engine/src/commands/review/selection-load.ts`, part of `#617`). It ports `_load_selection` and `bound_reviewer`, the receipt `lookup`, `_valid_receipt`, `_ttl` and `_stale`, and the `_selection_review_range` check when git is not needed. It returns the worker run and reviewer the receipt binds, or the action Python prints for a missing, duplicate, invalid, expired or unnamed receipt and for a TTL that is not a number. The TypeScript round does not call it yet.
- It defers to Python, before any effect, wherever Python prints anything else. That covers a fresh select for a receipt that is not a reviewer's, a dispatch-check and retry for an unbound or mismatched receipt, and a range only git can match. It also covers the identity router's lookup observer, harness overlays, and text Python prints from an assets, ledger or catalog error. It defers on a set TTL that the YAML reader cannot tell from a float, on any timestamp but the `isoformat` text with an offset that `select` writes, and on text outside ASCII.
