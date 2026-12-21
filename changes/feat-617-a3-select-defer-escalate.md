---
bump: patch
---

- Add `engine/src/commands-routing/` with TypeScript `runSelect`, `runDefer` and `runEscalate` for the argument parsing, argparse errors and input refusals that match `orch.py` byte for byte in an empty sandbox. Every case that needs the catalog, assets, quota state or ledger returns `defer` so Python stays authoritative; nothing is wired into `cli.ts` yet (part of `#617`).
