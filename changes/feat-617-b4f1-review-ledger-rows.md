---
bump: patch
---

- Read the review rounds of a ref from the ledger in TypeScript under `engine/src/commands/review/` (not yet wired into `cli.ts`; the Python command stays authoritative). The reader follows `JsonlStore.iter_entries`: numbered archives, then the active file, with Python's line positions, access errors and validation messages. It returns the rows of the asked events only. Each row keeps its JSON types: a float, a string or bool count, NaN, a repeated key, an integer above 2**53 or deep nesting defers to Python. A rollup index, an ordered or split ledger, a carriage return or a rotation during the read defers too. `_review_rows` follows with the peer rounds under the cap key, legacy run spellings, `remember_round` and the raw-row checks of `attach`. The identity router stays an injected hook. Process tests compare fixed cases and seeded random ledgers with the Python oracle on real files (part of `#617`).
