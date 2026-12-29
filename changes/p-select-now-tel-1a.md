---
bump: patch
---

- Align native `select` receipt telemetry (`quota_reason_mask` canonicalization/omission/fail-closed validation and `task_shape` backslash normalization, empty omission, and orchestrator path features) and Path Antibodies A2 path filtering (`selectPathAntibodies` rejects control characters, nonprintable chars, and colons while keeping literal dot-prefixed `~`; `compileBrief` short-circuits empty paths and rejects non-finite `nowMs`). Adds differential parity tests in `select-telemetry.process.test.ts` and unit tests in `select-antibodies.test.ts` (Part of #618).
