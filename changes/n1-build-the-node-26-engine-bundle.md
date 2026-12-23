---
bump: patch
---

- `pnpm build:bundle` in `engine/` builds the engine as one readable Node 26 file, `scripts/engine.mjs` in the skill folder (generated, not committed), and its `--self-check` reports `"runtime": "node-bundle"`.
