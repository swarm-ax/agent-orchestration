---
bump: patch
---

- Wire cross-PR lineage into the TypeScript review round under `engine/src/commands/review/` (not yet wired into `cli.ts`; the Python command stays authoritative). A PR's first round reads its start once from the v4 state store. A follow-up starts at its inherited depth, and the cap step returns the same start for the pack input. Without lineage, or at a root, the round is exactly Python's. A clean, clean-tree, fully covered round certifies its observed blobs as pending in one store transaction. A failed write only warns. Differential process tests compare the first round with Python's `validate_new_round`, and the certified-blob split with `collapse_certified_blobs`, on a temp git repo and a temp v4 store (part of `#617`).
