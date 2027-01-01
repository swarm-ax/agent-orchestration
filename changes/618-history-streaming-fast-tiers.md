---
bump: patch
---

- Stream `history --usage` row by row into accumulators (or compact `--last` summaries) instead of retaining raw ledger rows in memory, and answer read-only past unapproved fast service-tier notes in `history` and `history --usage` with Python parity for `--last` windowing, `codex`/`openai` `flex` standard tiers, repo policy `Usage.flag_unapproved_fast` precedence, per-thread counting, and deferring on slash provider IDs (Refs #618; supersedes #3638).
