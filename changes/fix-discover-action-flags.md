---
bump: patch
---

- Pass `"discover"` to `formatIntegrityIssues` in `engine/src/commands/ops/discover.ts` so `discover` integrity `action:` lines never suggest unsupported `--exclude-provider` (`#618`).
