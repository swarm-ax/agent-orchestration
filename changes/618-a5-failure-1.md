---
bump: patch
---

- Eliminate real-host config/policy defer blockers for `failure` (Row A5 `failure-1`, Part of `#618`): support `catalog.local.yaml` refusal patterns (ignoring `refusal_text_patterns`, matching Python), repo policy `Known failures` / `Refusal` / `Ledger` overrides (dropping the whole override if any known key is invalid), harness refusal/timezone preference overlays, non-UTC `quota_reset_timezone` and explicit `(Zone)` reset timestamps including DST transitions and raw-newline fallback, `instance-limit` `active_role` lookup when `--role` is omitted, and `~` handling in `--repo` (`expanduser`) and `--assets` (literal `~`, matching Python).
