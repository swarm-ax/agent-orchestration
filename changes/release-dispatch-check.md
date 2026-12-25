---
bump: patch
---

- Release `dispatch-check` alongside `check`, `item`, and `log` to the native engine by default via `RELEASED='check item log dispatch-check'` in `orch-launcher.sh` and `PROVEN` in `stages.ts`, and harden non-canonical own-label and unverified active-receipt defers before writing (delete `dispatch-check` from `RELEASED`, set `preferences.runtime.slice_overrides: {dispatch-check: python}`, or export `AO_ENGINE=python` to roll back; Part of `#618`).
