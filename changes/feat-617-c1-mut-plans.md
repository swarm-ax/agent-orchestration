---
bump: patch
---

- Port the first mutating plan commands to TypeScript (`engine/src/commands/plans/`, part of `#617`): `pause --plan P --reason R`, `resume --plan P` and `plan reopen P` on an existing plan file edit the plan's `orch:paused` / `orch:closed` marker line through the `plan-catalog` lock and staged-replace kernels and print exactly what `orch.py` prints. Anything the oracle also reads or writes (assets, plans directory, ledger, thread snapshots, Threads columns, `--item`, `--ref`, `plan close`, `item`, `decide`) and any odd file (links, FIFOs, huge, non-ASCII, ENOTDIR, unreadable) defers to Python without writing. Differential process tests run the real `orch.py` and the port in two identical sandboxes and compare exit code, stdout, stderr and the whole file tree.
