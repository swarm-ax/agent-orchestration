---
bump: patch
---

- `probe` answers natively when Codex or Claude settings default to a fast tier: it prints the restore action or note, weighs `approved_fast` grants (deadline, `ultrafast`, `min_headroom`) and keeps an expired grant while the settings file is still fast.
- `probe` reads the bundled catalog without `--catalog`, so standard tiers such as `flex` need no restore, and it skips a Codex config with an impossible date such as `0000-01-01`, as Python does.
