---
bump: patch
---

- Resolve Git against the current PATH and working directory on each native engine call.
- Skip missing PATH entries without starting a child process for each entry.
