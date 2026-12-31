---
bump: patch
---

- Native `land-check` compares merged file contents as bytes, checks for external Git drivers before replay, and reports cleanup failures without repeating the operation in Python (#3429).
