---
bump: minor
---

- The native binary now carries nine Slice C commands (`item`, `decide`, `plan-check`, `board`, `tick`, `snapshot`, `retro-check`, `backlog`, `check`) when the TypeScript engine is opted in (`AO_ENGINE=ts`, `#617`). The commands that lock through a descriptor in `spawnSync` still run the Python bridge. The default engine stays `python`.
