---
bump: patch
---

- Native `dispatch-check --selection … --final-review` answers without Python when the call leaves out `--base`/`--head` or names a range that moved from the receipt's: it prints the same retry command with the receipt's range (Part of #618).
