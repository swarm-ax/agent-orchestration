---
bump: minor
---
- Set `AO_ENGINE=ts` for the Node CLI to run eligible `pipe` and `pipe batch` steps in TypeScript. Python remains the default and handles keyed steps, forced color output and explicit deferrals. Python pins in `preferences.runtime.engine` and `preferences.runtime.slice_overrides` take precedence. Set `AO_ENGINE=python` to switch back.
