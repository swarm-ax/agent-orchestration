---
bump: patch
---

- Pipe steps now execute accepted CLI forms (`--json`, generated and explicit `--idempotency-key`, `item --help` with a key, and blank `snapshot` path flags) in the TypeScript worker with unchanged CLI stdout, stderr, and exit codes, and `AO_ALLOW_PYTHON=0` now blocks Python fallback in pipe before effects.
