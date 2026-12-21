---
bump: patch
---

- Request structured `ITEMS: <id>:<class>:<real|ci|contrived>` lines for non-clean reviewer verdicts and sharpen `REVIEW VERIFICATION:` to trust exact-SHA green CI when `rerun` is `false` in `engine/src/brief.ts`, and update `skills/agent-orchestration/references/review.md` to reflect existing `ITEMS:` parsing and `--adjudicate` support (Part of #1329).
