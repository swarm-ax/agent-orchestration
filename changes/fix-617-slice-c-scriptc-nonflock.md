---
bump: patch
---

- Clear the remaining non-`flock` `scriptc 0.5.2` static-lowering errors, dynamic slots, and copy warnings on `slice-c.ts`: switch `commands/plans/close.ts` from named regex groups to indexed capture groups, switch the input-free `rev-parse` calls in `commands/ledger/log.ts` and `commands/ops/usage.ts` to `spawnTextExec` (keeping `core/git-node.ts` byte-exact), replace the recursive `Json`/`Extra` slots in `commands/ops/operator-turn.ts` and `commands/ops/turn-text.ts` with flat `JsonField` tuples and a `leaseJson` helper, and update `engine/src/slice-router/README.md` (part of `#617`).
