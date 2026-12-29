---
bump: patch
---
- Release `scope` to the native engine by default. Unsupported forms still defer to Python. Pin the command to Python with `preferences.runtime.slice_overrides.scope: python` in `assets.yaml` (Part of `#618`).
