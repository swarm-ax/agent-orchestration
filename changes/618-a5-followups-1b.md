---
bump: patch
---

- Handle `<ledger>.gates.json` natively in `followups --done` and `--rekey` (Row A5 `followups-1b`, Part of #618): add pre-write defer guards (numeric gate-digest fields, storage/env/host-id/rotated-segment checks, unreadable or non-plain gate index) and post-commit SQLite-locked gate-state updates appending `resolved-followups-done` or `resolved-association` to the ledger.
