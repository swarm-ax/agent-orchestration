---
bump: patch
---

- Record released engine calls when the state directory already exists (#618).
- `check` and `board` warn when a released command defers too often in 24 h.
- Add `node engine/tooling/shadow-counts.ts --released`.
