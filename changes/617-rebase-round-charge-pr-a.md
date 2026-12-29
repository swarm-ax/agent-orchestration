---
bump: patch
---

- Add opt-in `"base-rewrite-preserving-patch"` version comparison in `record_patch` (`orch_gate_version.py`, `orch_gate_version_io.py`, `orch_review_cap.py`) and its TypeScript mirror (`engine/src/commands/landing/version-observation.ts`) so unchanged rebases onto a non-ancestor or retargeted base (e.g., stacked PRs after squash-merge of the parent, `#2644`) keep `charge_v1 = 0` and `preserved_from = key` without charging a spurious review round. Anti-rollback, disjoint history, conflicts, any edit, `preserves()`, and post-cap gates remain fail-closed (Part of `#617`).
