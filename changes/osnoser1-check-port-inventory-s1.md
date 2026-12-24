---
bump: patch
---

- The TypeScript engine now answers `check` on a host with its own preference values and an active runtime (`Part of #617`, `Part of #618`): preferences that `check` only validates may differ from the shipped example, and `preferences.runtime`, `AO_ENGINE` and `AO_NATIVE` settings that raise no repair or conflict no longer defer it. Output is Python's, including the `ts` engine latency note. Refused values, conflicts and preferences with further effects still defer to Python.
