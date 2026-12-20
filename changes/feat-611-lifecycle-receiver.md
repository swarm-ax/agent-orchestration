---
bump: minor
---
- Add zero-token harness lifecycle hook receiver (`engine/src/lifecycle-events.ts`, `engine/src/lifecycle-sanitize.ts`, `engine/src/lifecycle-hook-cli.ts`) emitting closed `reason_category` + deterministic 16-hex `reason_hash` (zero raw free-form error text), with `AO_HOOKS=0` kill switch, byte-bounded chunked stdin reading, and fail-open snapshot fallback (read-only lifecycle projection replay lands in follow-up slice 1b).
