---
bump: patch
---

- Activate `review-round` under `ts` only via Slice B (`PORTED_COMMANDS`, `SLICE_B_COMMANDS`, `wire-node.ts` with `followRound` fallback on defer, and `slice-b-native.ts` keeping native `scope` at zero scriptc divergences), keeping `review-round` out of `stages.ts` and shadow `FORMS` (`#617`).
- Fold temporary P4c/P5 barrels (`entry-p4c.ts`, `entry-p5.ts`) into `engine/src/commands/review/entry.ts`, run all deferrable prechecks before `makedirs` and review lock acquisition, and convert post-lock state-flip defers into fail-closed exit 1 with an `action:` line (Architect Checks `#64`/`#66`).
