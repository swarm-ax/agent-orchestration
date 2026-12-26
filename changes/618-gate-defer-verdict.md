---
bump: patch
---

- Port the plain `defer` gate verdict (`defer` for implementer, reviewer stages 1-3, and orchestrator without `--pool-busy`, `--user-hold`, `--plan`, `--ui`, `--prefer-family`, `--below-tier`, `--catalog`, or `--full`) to the TypeScript engine using `recordGate` via a narrow `deferGatePorts` adapter; reject Python `str.isspace()`-blank `--assets`/`--ledger`, anchor relative `--ledger` to `env.cwd`, and re-resolve symlinked gate targets under the lock in `gate-state.ts`. `--user-hold`, `--pool-busy`, and unmodelled forms continue deferring to Python before any write (Part of #618).
