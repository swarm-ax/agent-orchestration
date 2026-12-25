---
bump: patch
---

- Release `check` to the native engine by default via `RELEASED='check'` in `orch-launcher.sh`, with direct `python3 .../orch.py` hand-off scoped to `RELEASED` when `AO_ENGINE` is empty and no shadow comparison on ordinary released runs (`preferences.runtime.engine: python`, `preferences.runtime.slice_overrides: {check: python}`, `AO_ENGINE=python`, and deleting `check` from `RELEASED` return `check` to Python; `#618`).
