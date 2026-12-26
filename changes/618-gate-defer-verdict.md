---
bump: patch
---

- Port the plain `defer` gate verdict (`defer` for implementer, reviewer stages 1-3, and orchestrator without `--pool-busy`, `--user-hold`, `--plan`, `--ui`, `--prefer-family`, `--below-tier`, `--catalog`, or `--full`) to the TypeScript engine using `recordGate` via a narrow `deferGatePorts` adapter (with optional `Gate.inputDigest` and two `SC6001` array-copy fixes in `gate-state.ts`/`state-files.ts`); reuse `blankPathOption` for blank `--assets`/`--ledger`, reuse `ladder.ts:buildLadder`, and anchor relative `--ledger` to `env.cwd`. `--user-hold`, `--pool-busy`, and unmodelled forms continue deferring to Python before any write (Part of #618).
