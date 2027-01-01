---
bump: patch
---

- Prepare identity and author receipt reads before taking the reviews lock in `scope`. Recheck the inputs after waiting and before writing.
