---
bump: patch
---

- Port the `land-check` preflight to TypeScript under `engine/src/commands/landing/` (not yet wired into `cli.ts`; the Python command stays authoritative): canonical target normalization, the forge source, receipt, adapter, merge-method and `--now` rules before the live range read, the merged-receipt reconcile, the skill-version and checkout compatibility holds, the post-cap review setting and correction hold, the inferred review range, the target admission and the identity policy tip. The range read, the target facts and the policy reads sit behind the new `PreflightFacts` and `TargetReader` ports. A differential process test compares about 3,130 operations with the Python oracle (part of `#617`).
