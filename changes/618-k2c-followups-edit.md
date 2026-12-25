---
bump: patch
---

- Add pure targeted line-editing primitives for `followups` in `assets.yaml` (`engine/src/commands/assets/followups-edit.ts`) matching Python's `_edit_followups` and comment-carrying rules byte for byte, with 337 differential cases (320 seeded + 17 explicit) and 27 defer cases in Suite 1 and no CLI wiring yet (Part of `#618`).
