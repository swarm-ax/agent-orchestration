---
bump: patch
---

- Inspect Codex `config.toml` and Claude `settings.json` for active fast-tier defaults before deferring `probe` and `probe --capabilities`, handle untargeted `codex`-harness probes via the existing codex filter, and allow untargeted string `probe.codex_home` entries when non-fast.
