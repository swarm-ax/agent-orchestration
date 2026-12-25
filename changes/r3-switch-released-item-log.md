---
bump: patch
---

- Release `item` and `log` alongside `check` to the native engine by default via `RELEASED='check item log'` in `orch-launcher.sh` and `PROVEN` in `stages.ts` (delete a word from `RELEASED`, set `preferences.runtime.slice_overrides: {<command>: python}`, or export `AO_ENGINE=python` to roll back; Part of `#617`, `#618`).
