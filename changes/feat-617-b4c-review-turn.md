---
bump: patch
---

- Port the pure rules of one `review-round` reviewer turn to TypeScript under `engine/src/commands/review/` (not yet wired into `cli.ts`; the Python command stays authoritative): the turn lookup, `--rebase-from` and `--merge-from` ranges and scopes, the check for a turn recorded on an equivalent ref with other evidence (with the legacy run spelling projection), same-turn evidence and `--resolves` amendments, and the implementer, delta-coverage and clean-class checks, with Python's exact messages. Differential process tests compare more than 11,000 operations with the Python oracle, 5,000 of them through the real `_record_review` with its I/O steps stubbed, on a fresh corpus of percent spellings, separators and SHA-length boundaries (part of `#617`).
