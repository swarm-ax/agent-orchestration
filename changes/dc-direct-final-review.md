---
bump: patch
---
- Handle direct `dispatch-check --final-review` edge cases natively in the engine: non-reviewer roles (`implementer`, `orchestrator`) hold on the review cap, `preferences.dispatch.verify: off` runs observation binding and final-review claim without writing a `dispatch-check` row, empty `--worker-run ""` adopts an observed turn or holds with the `--worker-run "$REVIEW_RUN_ID"` retry command, and `%`-encoded `--worker-run` turns claim natively beside exact review rounds (Refs `#618`).
