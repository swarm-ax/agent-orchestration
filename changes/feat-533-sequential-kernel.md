---
bump: minor
---

- Add standalone pure-Python sequential statistics kernel `skills/agent-orchestration/scripts/orch_sequential.py` (`ConfidenceSequence`/`prpl_eb_cs`, `PairedLossEProcess`/`paired_loss_eprocess` with `R_drop` rollback detector and `restart_on_rollback` hysteresis, `global_e_value`, `PageCUSUM`, `PairedDiffEProcess`, `BettingSREDetector`, `fixed_n_betting_lcb`, and `kaplan_meier_median`) with deterministic `to_dict()`/`from_dict()` checkpoint round-trips.
- Add language-neutral golden contract vectors `engine/contracts/sequential-v1.json` and seeded Monte Carlo / checkpoint / edge-case unit tests in `tests/test_orch_sequential.py`.
