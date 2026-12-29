---
bump: patch
---

- Native `land-check` shares a 30-second reviews-lock budget across admission and rechecks, capped by the remaining `--wait-checks` deadline. It reports contention in engine-call telemetry, releases the lock before reloading changed evidence, and stops before writing when the lock wait expires (#618).
