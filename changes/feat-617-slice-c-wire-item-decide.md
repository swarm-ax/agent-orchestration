---
bump: patch
---

- Wire `item` (`runPlansItem`) and `decide` (`runPlansDecide`) in `engine/src/slice-router/slice-c.ts`, keeping `slice-c-native.ts` unchanged because `plan-catalog/lock.ts` still uses an fd lock helper blocked by `scriptc` (part of `#617`). Update `engine/src/slice-router/slice-c.process.test.ts` with mutating differential parity cases and unsupported sub-mode defer cases, and refresh the `item`, `decide`, and `SC6014` entries in `engine/src/slice-router/README.md`.
