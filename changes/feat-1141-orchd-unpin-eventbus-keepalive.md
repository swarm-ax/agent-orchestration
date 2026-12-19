---
bump: minor
---

- Unpin `cwd` from the `orchd` handshake and canonicalize relative filesystem path flags in TypeScript against each request's `cwd` so callers across distinct worktrees and directories share one daemon without `-32001 VERSION_SKEW` while keeping caller contexts isolated.
- Partition `EventBus` waiters by repo and kind (preserving exact wildcard and `null`-repo semantics) with a configurable cap defaulting to `1024` (`AO_EVENT_MAX_WAITERS`) instead of a flat 64-waiter broadcast.
- Enable HTTP/1.1 `keep-alive` on loopback in `daemon-http.ts` while tracking and cleanly destroying idle sockets on shutdown and returning `Connection: close` on errors or client request.
