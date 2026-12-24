---
bump: patch
---

- The TypeScript engine now answers `check` on a host whose providers use more of the assets keys (`Part of #617`, `Part of #618`): pool `aliases` (as a list), `windows`, `exhausted_until`, `effort_key`, `model_efforts` and the fast service tiers; group `policy`, `windows`, `exhausted_models`, `exhausted_until` and `unprobed`; and Antigravity `probe.home`. Anything Python reports something about, or the engine does not model, still defers to Python.
