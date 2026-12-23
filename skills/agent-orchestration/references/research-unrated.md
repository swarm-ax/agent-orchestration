# One-time research for unrated models

Run this once when discovery returns a model missing from `catalog.yaml` + `catalog.local.yaml`, marked `rating: unrated`, or lacking rated scores for needed non-emergency efforts.

1. Look up intelligence scores per reasoning effort once: prefer Artificial Analysis Intelligence Index (`artificialanalysis.ai/models/<id>`), then vendor evaluations; when no benchmark exists, record `rating: estimated` with numeric estimated `scores` per effort and a brief note (`scripts/orch check` rejects an estimated entry without them).
2. Record `scores`, `source` (with version + retrieval date in `index_versions`), `cost`, `family`, and `confidence` (`high` or `low`) in `catalog.yaml` (via PR) or `catalog.local.yaml`.
   Agents never set `review_distinct`. Leave that decision to the user.
3. Reuse the recorded entry on subsequent tasks and suggest an upstream PR with the new data.

Cost classes: `cheap` (high-volume/mini tiers) · `normal` (default flagship) · `expensive` (scarce/verbose top tier) · `emergency` (highest-cost tier, ask once before use).

## Catalog hygiene and lineage

- For pay-per-use models, record `usage_usd_per_million` (`uncached_input_tokens`, `cached_input_tokens`, `output_tokens`).
- When a new model supersedes an older catalog entry, add `replaces: <old_model_id>`. When an existing model's weights change, add `prior_epoch: YYYY-MM-DD`.
- `scripts/orch check` warns when an active model's index `retrieved` date exceeds `preferences.catalog.stale_days` (default `90`; `0` disables).
