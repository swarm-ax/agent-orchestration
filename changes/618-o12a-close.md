---
bump: patch
---

- engine (`plan close`): handle `.forge-states.json` cached open-ref advisories read-only and port the retired `evidence_store` "store cannot act" predicate (no spawn, no lock; defers read-only only when an executable store could run; Part of #618).
