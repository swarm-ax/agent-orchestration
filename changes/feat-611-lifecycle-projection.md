---
bump: minor
---
- Add read-only deterministic lifecycle projection (`engine/src/lifecycle-projection.ts`) and explicit-mode `--project --input raw|normalized` replay in `engine/src/lifecycle-hook-cli.ts`, preserving per-session capture order when timestamps are missing and keeping sessions active across `turn.stop` and `subagent.stop` (slice 1b).
