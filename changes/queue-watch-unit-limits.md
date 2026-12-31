---
bump: patch
---

- Give the queue watch user service room for the processes it starts (512 MB, half a core) and leave them running when the service exits, so a notifier or an engine download is never killed with it.
