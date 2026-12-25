---
bump: patch
---

- Add **AC-16c** top-level `failure` command orchestrator (`failure.ts`, `failure-policy.ts`, `entry-failure-cmd.ts`) under `engine/src/commands/assets/`, composing AC-16a and AC-16b with real-Python differential tests against `orch.py failure` and defer-before-write guards (Part of `#618`).
