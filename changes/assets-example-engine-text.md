---
bump: patch
---

- Correct the runtime-engine text in `assets.example.yaml` and `assets-updates.md`: the launcher reads only the environment, so an unset or empty `AO_ENGINE` runs Python whatever `preferences.runtime.engine` says, and `preferences.runtime.slice_overrides` pins a command's runtime inside the engine instead of being a dry run (Part of #618).
