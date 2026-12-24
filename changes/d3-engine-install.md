---
bump: patch
---

- `preferences.runtime.engine_install` (`auto` by default, `ask` or `off`) and `AO_ENGINE_INSTALL` now decide whether a launcher miss starts the background engine download. Only `auto`, or no setting, downloads; `ask`, `off` and `engine: python` never do. The launcher reads the assets file with one `grep` and accepts each of `engine_install` and `engine` only as one plain line: any other form, or an unknown `AO_ENGINE_INSTALL`, downloads nothing, and on that miss `scripts/orch check` prints one `action:` line naming the edit (under `ask`, the install command). `AO_OFFLINE=1` still forbids any download.
