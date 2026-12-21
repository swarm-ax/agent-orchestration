---
bump: minor
---

- Zero-token supervision, slice 1 (`#612`, `#498`): a deterministic all-plans tick evaluator in `engine/src/supervision/` reproduces the claims and `action:` decisions of `orch.py tick --plans-dir --snapshot` from plan state and a conversation snapshot, with zero diff over recorded Python replays; a replayed quiet hour causes no wakes. When an item's worker thread is the plan's own `Owner thread`, the evaluator reports `self-assigned` with `reconcile <plan>/<item> with its next milestone; no child result to collect` instead of asking to collect a child result; other abandoned-child warnings are unchanged. New `preferences.tick.sources` (default `llm`, also `local`, `auto` or a list of `llm` and `local`) decides whether the evaluator is consulted; `orch.py check` names the repair for an invalid value. No harness consults it yet, so behaviour is unchanged at the default.
