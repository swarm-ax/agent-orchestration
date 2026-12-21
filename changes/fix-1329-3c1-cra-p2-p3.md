---
bump: patch
---

- Fix CRA Slice 3c-1 P2/P3 defects: enforce `High risk: source:` and safe `--no-replace-objects` refs in `orch_review_carb.is_hygiene_delta`, register opt-in `hygiene_paths` with empty default, include subtree OIDs and align Python/TypeScript `compute_deps_fingerprint` parity, keep pure Python CARB/lineage/ratchet rules active under `AO_NO_DAEMON`/`AO_ENGINE=python`, batch `collapse_certified_blobs` Git lookups, update `carb_state` on adjudicated `cap_decision` flips, and allow `final_pending` with zero hard blockers to land. Part of #1329.
