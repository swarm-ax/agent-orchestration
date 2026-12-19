---
bump: minor
---

- Add catalog hygiene checks to `orch.py check`: warn when an active model's `index_versions[source].retrieved` age exceeds `preferences.catalog.stale_days` (default `90`, `0` disables), warn when an active `pay_per_use` model lacks `usage_usd_per_million`, validate `replaces:` lineage (unknown predecessor, self-reference, cycles), print declared lineage, and flag uncataloged `--available` models with a `references/research-unrated.md` action.
- Support lineage-only cold-start priors in `orch_calibration.py`: models declaring `replaces: old_model_id` inherit the predecessor's Level-1 residual discounted by `0.30` (preserving `0.0` on empty ledgers), and `orch.py history --models` reports declared lineage and non-binding sibling hints for cold-start models.
- Prefer an eligible `replaces:` successor over its superseded predecessor in `orch.py select` only within tied tier, policy, pacing, cost class, and effort before ascending score; unavailable or below-tier successors never hold or exclude the predecessor.
