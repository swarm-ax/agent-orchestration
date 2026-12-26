---
bump: patch
---

Record released engine calls when the state directory already exists, add a pure 24h defer-health assessment helper (`degraded` and `other_blind` triggers) surfaced as a stderr advisory in `check` and `board`, and add `node engine/tooling/shadow-counts.ts --released` (#618).
