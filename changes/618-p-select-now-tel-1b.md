---
bump: patch
---

- **Native engine `orch launch --now`, `--ledger`, and `--paths` parsing (P-Select-Now+Tel 1b, #618):** Parse `launch` CLI flags with the shared `parseArgsWith` reader and strict `clock.ts` parser, supporting `--now` (last-wins, `Z`/`±HH:MM`), `--ledger` (last-wins, safe paths), and repeated `--paths` (`--paths a b` and `--paths=a`). Unparseable/naive `--now`, unsafe `--ledger`, empty/missing `--paths`, and unsupported `--repo` defer cleanly to Python with zero writes.
