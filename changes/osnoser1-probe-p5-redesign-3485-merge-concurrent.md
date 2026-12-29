---
bump: patch
---

- Keep live `probe` edits scoped to the active harness, preserve a leading BOM and untouched comments, and report invalid group fields before sampling.
- Merge live `probe` samples with concurrent assets updates and request a retry when the sampled account or harness view changes.
