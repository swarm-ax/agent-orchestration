---
bump: patch
---

- The TypeScript engine's `select` now answers pools with `model_efforts` (matched by canonical catalog ID or alias) across implementer, reviewer, orchestrator, and argument-refusal paths, matching `orch.py` byte-identically while continuing to defer invalid `model_efforts` shapes, unmodelled paths, and `max_concurrent`/`manual_reset`/`tpm_limit` pools to Python (Part of `#618`).
