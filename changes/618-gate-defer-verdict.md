---
bump: patch
---

- Port the plain `defer` gate verdict (`defer` for implementer, reviewer stages 1-3, and orchestrator without `--pool-busy`, `--user-hold`, `--plan`, `--ui`, `--prefer-family`, `--below-tier`, `--catalog`, or `--full`) to the TypeScript engine using the existing `nodeGatePorts` and `recordGate` `.gates.json` writer; `--user-hold`, `--pool-busy`, and unmodelled forms continue deferring to Python before any write (Part of #618).
