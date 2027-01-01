---
bump: patch
---

- Reuse the Git executable selected by the native engine for each PATH and relevant working directory.
- Skip missing PATH entries without starting a child process for each entry.
