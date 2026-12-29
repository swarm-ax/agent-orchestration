---
bump: patch
---

- Check named claims (`github.com/owner/repo#task-1`, `#task-1`) against plan pauses natively in `select`, so an unrelated paused plan no longer hands the call to Python.
