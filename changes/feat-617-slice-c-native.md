---
bump: minor
---

- The native binary now carries eight Slice C commands (`item`, `decide`, `plan-check`, `board`, `snapshot`, `retro-check`, `backlog`, `check`) when the TypeScript engine is opted in (`AO_ENGINE=ts`, `#617`). The commands that lock (including `tick`) through a descriptor in `spawnSync` still run the Python bridge. The default engine stays `python`.
