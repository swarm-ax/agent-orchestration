---
bump: patch
---

- `launch` reads more spec values natively: decimal and very large numbers, collections and non-text offers are refused with Python's wording, and a reviewer spec with `--available` no longer echoes the unknown implementer (part of #618).
