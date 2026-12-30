---
bump: patch
---

- `dispatch-check` now handles flag-based `--expected` observations natively in TypeScript (including `--harness`, `--repo-dir`, `--role`, `--complexity`, `--risk`, `--service-tier`, and `--worker-run`), matching Python byte-for-byte without handing off `"an observation records a gate"`.
