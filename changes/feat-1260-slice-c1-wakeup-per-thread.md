---
bump: minor
---

- The daemon wakeup services now isolate state per `targetThreadId`: `daemon.wakeup.expect`, `.cancel`, `.record` and `.poll` accept an optional `targetThreadId`, so an urgent flush, a completed or cancelled group, or an expiry on one thread never drops or mixes another thread's pending wakeups or expected groups. Omitting it keeps the previous shared behaviour, `daemon.services.status` still reports `wakeup.pending` and `wakeup.groups` summed across threads, and idle threads are dropped with at most 256 live (oldest evicted) (part of `#1260`).
