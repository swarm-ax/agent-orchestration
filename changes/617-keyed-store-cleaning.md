---
bump: patch
---

- Native keyed calls clean the receipt store before they run the command, in the order Python uses. A store that another process breaks meanwhile is refused instead of answered as a success, and a call that has changed the store is no longer left to Python (Part of #617, #3565).
