---
bump: patch
---

- Port the target fact reader of `orch_gate_target` to TypeScript under `engine/src/commands/landing/` (not yet wired into `cli.ts`; the Python command stays authoritative): the reviewed range, the `--forge-state` live range, each remote's target branch, tip, ancestry and policy, the refetch fix for missing objects, the explicit `--base` range error, and the unknown target for a timeout or a failed read. A failed or timed-out `git remote` read hands the decision back to Python instead of reading as no remotes. Network, policy-file and forge-remote reads are ports, and a `TargetReader` binds the reader and the admission hold for land-check. A differential process test compares about 2,100 operations with the Python oracle (part of `#617`).
