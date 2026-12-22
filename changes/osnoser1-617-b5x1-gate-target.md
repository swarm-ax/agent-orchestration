---
bump: patch
---

- Port the pure target decisions of `orch_gate_target` to TypeScript under `engine/src/commands/landing/` (not yet wired into `cli.ts`; the Python command stays authoritative): the remote choice, what one remote's Git facts say about its target branch, a `--head` that is not a commit, the `Prod-remote` redirect, and land-check's admission hold with its setup and retry steps. The fact reader that gathers the target facts comes next. A differential process test compares about 3,400 operations with the Python oracle (part of `#617`).
