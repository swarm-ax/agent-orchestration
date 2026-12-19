---
bump: patch
---
- Calibration: include unreviewed non-high-risk `ok` attempts as interval-censored observations with causal stratum priors via `selection.calibration_unreviewed_ok_weight` (default `0.5`; `0.0` restores exclusion), and reset reverted attempts to `SEVERE` at full weight.
- Selection history: preserve `model` on compacted `review-round` entries and bump `_SUMMARY_FORMAT` to refresh cached summaries.
- Ranking: replace raw `reset.timestamp()` ahead of cost class and effort with an expiring-surplus guard, keeping reset timestamps as a tie-break after cost class and effort.
