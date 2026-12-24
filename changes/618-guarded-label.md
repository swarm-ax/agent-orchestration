---
bump: patch
---

- A handler of `item`, `log`, `pause`, `resume`, `decide`, `reopen`, `close` or `retro` that throws in the engine is now recorded as `handler failed`, not `other`, so the shadow report sees it (`#618`).
