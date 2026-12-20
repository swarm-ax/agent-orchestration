---
bump: minor
---

- Add standalone TypeScript session ambient-context kernel under `engine/src/session-ctx/` (`validateSessionContext`, `resolveEffectiveArgs`, atomic `0700`/`0600` symlink-safe local file store with TTL pruning, strict `--json-args` expander rejecting unknown/prototype-pollution/NUL inputs with safe `--flag=value` dash handling, and deterministic `formatCompactSchema`) with unit tests (`Part of #1143`).
