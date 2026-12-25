---
bump: patch
---

- `dispatch-check --selection` in the TypeScript engine now enforces `require_shorthand_receipt_scope` (`exact_shorthand: true`), refusing mismatched bare-label `--ref` or repository with the same exit code and action line as `orch.py` while deferring unmodelled inputs with zero writes (#618).
