---
bump: patch
---

- Release `select` alongside `check`, `item`, `log`, and `dispatch-check` to the native engine by default via `RELEASED='check item log dispatch-check select'` in `orch-launcher.sh` and `STAGE_1` / `PROVEN` in `stages.ts` (delete `select` from `RELEASED`, set `preferences.runtime.slice_overrides: {select: python}`, or export `AO_ENGINE=python` to roll back; Part of `#618`).
- A `select` answered by the engine can print an advisory `note:` on stderr when `--available` omits a sibling account; stdout and exit codes are unchanged.
