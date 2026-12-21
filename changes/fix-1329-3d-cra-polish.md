---
bump: patch
---

- Polish CRA Slice 3d: honor `carb_decision == "redesign-required"` in `orch_review_policy._review_outcome`, retain `carb_decision`/`carb_state` in `orch_selection_history`, keep `orch_brief_bridge.recent_path_antibodies` active under `AO_NO_DAEMON=1`/`AO_ENGINE=python`, require `dirty is False` for `hygiene_delta`, and handle gitlinks (`160000`) in `is_hygiene_delta`. Part of #1329.
