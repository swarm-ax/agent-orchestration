---
bump: patch
---

- The engine's `review-round` binds `--selection` before the round, as Python's `review_round_cmd` runs `_load_selection` first (`engine/src/commands/review/review-cli.ts`, part of `#617`). The round goes on with a copy of the arguments that names the bound worker run and reviewer, or prints the action Python prints with exit code 1. Without the selection reads the round still defers `--selection`, and no argument changes before its last deferral.
- The TypeScript round's lineage now judges the round with the independence reader (`round-lineage.ts`). A resolution by a run that is not an author's counts, and an author's run certifies nothing. The engine's CLI does not run this round yet.
