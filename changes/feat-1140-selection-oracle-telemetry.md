---
bump: minor
---

- Add additive `SelectClaimed` v1 telemetry fields (`task_shape` and `quota_reason_mask`) to `engine/contracts/events-v1.json` without changing existing event lines; live Python emission awaits `#1064`.
- Add language-neutral golden math oracle `engine/contracts/selection-math-v1.json` covering `primal_dual_shadow_price`, `mnar_interval_censored`, `reviewer_defect_complementarity`, and `expiring_surplus_tie_break`, with self-consistency checks in `engine/src/contracts.test.ts`.
