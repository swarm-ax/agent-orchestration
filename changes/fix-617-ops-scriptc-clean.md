---
bump: patch
---

- Cleared the two remaining `scriptc 0.5.2` static-lowering sites in `engine/src/commands/ops/` with no behaviour change (part of `#617`): replaced `bytes.at(-1)` with `bytes[bytes.length - 1]` after the existing non-empty check in `usage-store.ts` (`SC2020`), replaced dynamic keyed reads in `view`, `auditRow`, and `snapshot` with direct typed field access in `operator-turn.ts` (`SC1090`), and guarded lease-row reads in `parseLease` with `Object.hasOwn`.
