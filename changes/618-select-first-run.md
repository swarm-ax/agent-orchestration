---
bump: patch
---

- Native `select` ranks a first run with no assets.yaml, checks an untracked `--rubric`, ignores `--ui` for reviewer and orchestrator as Python does, and ranks with `preferences.review.max_rounds` or `preferences.dispatch.verify` set when the call has no item (Part of #618).
