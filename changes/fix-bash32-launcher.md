---
bump: patch
---

- Keep `skill_identity` in `scripts/orch-launcher.sh` compatible with macOS `/bin/sh` (bash 3.2) by parenthesizing the `case` pattern inside command substitution, fixing the syntax error introduced in `v0.149.0` (`#2529`) that broke `scripts/orch` on macOS even when `AO_ENGINE_FINGERPRINT` is unset.
