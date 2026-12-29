---
bump: patch
---

- The engine no longer reads a generated item ID as a plan label, so `select` cannot dispatch past a pause on a plan table without an `ID` column (#618).
