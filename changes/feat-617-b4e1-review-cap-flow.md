---
bump: patch
---

- Port the cap step of a `review-round` turn to TypeScript under `engine/src/commands/review/` (not yet wired into `cli.ts`; the Python command stays authoritative): `validate_new_round` with the round budget, the hygiene delta at the cap and the final review of the pinned range after a cap decision; the repeated-turn correction replay and divergence check; `require_coordinates`; the staged candidate binding of `bind_staged`, which hashes the changed paths from one `diff-tree` and one `cat-file --batch` read as bytes; and the turn's merge-chain and target checks, with Python's exact messages. The ledger history, the correction cycle, the identity router and the commands they print stay injected hooks. Differential process tests compare more than 12,000 operations with the Python oracle (part of `#617`).
