---
bump: patch
---

- Report the review cap and gather the round report's inputs in TypeScript under `engine/src/commands/review/` (not yet wired into `cli.ts`; the Python command stays authoritative). `finishRecording` follows `_finish_recording`: a row that records a cap decision prints the cap report (`report_recorded_cap` and `report_cap_decision`: land, close and redesign with the round evidence, ask, or the final review brief), and any other row prints the round report. A ledger read error prints the restore action. `reportInputs` follows `_report_inputs`: the blocking findings against the implementer since its last escalation, and the implementer's last selected rung. The ledger reader, the identity router and the redesign evidence are injected hooks. Seeded differential tests compare both with the real `_finish_recording` and `_report_inputs` (part of `#617`).
