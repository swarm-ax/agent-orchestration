---
bump: patch
---

- Native `land-check` compares merged file contents as bytes, skips signature verification during remerge evidence, and reports cleanup failures without repeating the operation in Python (#3429).
