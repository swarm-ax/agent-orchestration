---
bump: patch
---

- **Native engine `orch launch --now` and `--paths` parsing (P-Select-Now+Tel 1b-A, #618, #2966):** Parse `launch` CLI flags with the shared `parseArgsWith` reader and strict `clock.ts` parser, supporting `--now` (last-wins, `Z`/`±HH:MM`, forwarded into model ranking and receipts in exact `RoutingEnv` property order) and repeated `--paths` (`--paths a b` and `--paths=a`). Unparseable/naive `--now`, empty/missing `--paths`, `--ledger` (deferred until PR B), and unsupported `--repo` defer cleanly to Python with zero writes.
