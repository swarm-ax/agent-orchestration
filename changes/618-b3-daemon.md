---
bump: minor
---
- Set `AO_DAEMON_BACKEND=ts` when starting the Node CLI with `daemon --foreground` to run eligible requests in TypeScript. Python remains the default and handles durable mode and deferred requests.
