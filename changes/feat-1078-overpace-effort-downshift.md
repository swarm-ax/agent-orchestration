---
bump: minor
---

- Add `preferences.select.pace_aware` (default `true`) and `preferences.select.pace_margin_pct` (default `10`, range `0..100`) to `orch_assets.py`, `assets.example.yaml`, and `orch_dispatch_quota.py` validation.
- Downshift over-pace pool offers (`used_percent - elapsed_pct > pace_margin_pct`) in `orch_ranking.py` to the lowest floor-meeting effort on the same model (or prefer an in-pace pool), emitting an `advisory: quota pacing ...` note while respecting `manual_reset`, `pay_per_use`, `high_risk`, `service_tier`, and empty-ledger picks.
- Guard emergency spend proposals in `orch_escalation.py` on over-pace pools when at least one in-pace non-emergency candidate meets the tier floor (falling back when none does).
