---
bump: patch
---
- Handle pinned post-cap correction reservations natively in the TypeScript engine with an all-5-`scope`-events guard (`implementation`, `review-round`, `select`, `complete`, `self-review`) that defers before output, write, or lock creation whenever a foreign unverified scope row requires a `scope` `ref_shadow` mark (Closes #2419, part of #618, refs #2233).
