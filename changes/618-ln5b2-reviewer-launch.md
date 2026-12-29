---
bump: patch
---

- **Native engine `orch launch` reviewer and orchestrator dispatch (LN-5b2, #618, #2796):** Launch manual reviewers (different-family, same-family and same-model stages) and manual or compiled orchestrators, with or without a single-item or multi-item plan, without Python. Match Python's `/` or `:` separator in model references, and defer to Python when the reviewer ranking records skip notes that the native scan cannot reproduce.
