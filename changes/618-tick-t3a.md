---
bump: patch
---

- Port child-health settings (`supervision.child_health` in `assets.yaml` and `Supervision.child_health` in repo policy) and child-plan discovery (`Reports to:` header and delegated open item threads, including `hecho`) into `engine/src/commands/board/child-health.ts`.
- Handle `tick --mine` (with `--snapshot` and `--from t3`) and `board --mine` natively when a coordinator has no child plans or child health is `"off"`, deferring cleanly before any lock or write when child summaries are needed.
