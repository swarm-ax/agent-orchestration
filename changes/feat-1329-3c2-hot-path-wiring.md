---
bump: minor
---

- Wire `orch_review_carb` hot-path helpers (`annotate_round`, `delta_blocks_cap_landing`, `check_divergence`) into `orch_review_cap`, skip round-count increments for verified `hygiene_delta` rounds, preserve `hygiene_delta`/`lineage_depth` in `orch_selection_history`, and join `select.paths` onto `review-round` rows in `orch_brief_bridge.recent_path_antibodies` (single-pass O(N)). Part of #1329.
