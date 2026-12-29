---
bump: patch
---

- Native `escalate` runs on a host without an assets file or a ledger folder, on the shipped defaults and any local catalog, and creates the ledger folder when it records. It also prints the review cap advisories Python prints and marks the rows it writes with `ref_shadow`. A label such as `pr-41` used to get its answer without the advisory or the marks. These calls used to go to Python, which a host without Python cannot run (Part of #3623).
