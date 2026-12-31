---
bump: patch
---

- Native `select` ranks a first run with no assets.yaml, checks an untracked `--rubric`, ignores `--ui` for reviewer and orchestrator as Python does, and reads `preferences.review.max_rounds` and `preferences.dispatch.verify` without handing the call to Python (Part of #618).
