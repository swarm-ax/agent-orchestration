---
bump: patch
---

- Add native `followups` assets writer and `followups-archive.jsonl` archive writer (slice K4, part of #618), reusing K2a's lock K / transaction and K2c's followup line-editing primitives with defer-before-lock preflight and guarded atomic archive writes.
