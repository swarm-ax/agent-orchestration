---
bump: patch
---

- Expire the shortened file deadline of the deadlock recovery test only after the attempt has reported ready, so a slow start on a loaded runner no longer fails it.
