---
bump: patch
---

- A native build's coverage run no longer blocks the event loop, so the 600 s limit of the IR emit can end a stuck emit while coverage is still running.
