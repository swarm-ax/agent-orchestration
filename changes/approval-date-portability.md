---
bump: patch
---

- Defer selection, emergency access and approval checks to the local Python interpreter when supported versions can disagree on an authorization timestamp. Keep standard offset timestamps and microsecond expiry comparisons native.
