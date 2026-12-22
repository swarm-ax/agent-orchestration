---
bump: patch
---

- Continue the TypeScript port of the `land-check` forge adapter under `engine/src/commands/landing/forge/` (not yet wired into `cli.ts`; the Python command stays authoritative). It adds the gh transport (`_gh`, `_graphql`) over the engine's `Exec` port with a `Clock` for deadlines, and the check evidence reads (`_normalize_checks`, `github_check_evidence`). Output decodes as a Python text pipe does, and each failure raises the exception `subprocess.run` raises. A differential process test checks about 4,200 calls against Python. They include one call of each shape that `orch_landing`'s tests send to their gh doubles, plus calibration calls that run real processes on both sides (part of `#617`).
