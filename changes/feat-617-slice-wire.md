---
bump: minor
---

- The slice router now runs in the CLI (`#617`): `AO_ENGINE=ts|hybrid` or `preferences.runtime.engine` makes `orch` handle Slice A commands (and, on the Node source, Slice C commands) in TypeScript and defer everything else to the Python bridge. The default engine stays `python`, so nothing changes without the setting. The native binary carries Slice A only until scriptc can compile the Slice C sites listed in `engine/src/slice-router/README.md`.
