---
bump: patch
---

- Start the TypeScript port of the `land-check` forge adapter under `engine/src/commands/landing/forge/` (not yet wired into `cli.ts`; the Python command stays authoritative). It adds Python's `json.loads` as the GitHub adapter reads gh output: ints kept apart from floats, `NaN` and `Infinity`, and the duplicate-key mode that raises `duplicate key`. It also adds the exception classes `orch_landing` raises and catches. A differential process test checks about 4,600 inputs against Python, including gh output recorded read-only on 2026-12-22 (part of `#617`).
