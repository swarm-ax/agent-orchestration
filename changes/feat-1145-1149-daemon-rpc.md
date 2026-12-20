---
bump: minor
---

- Expose daemon JSON-RPC routes for service counters, wakeups, ambient probes, ETags, effort ceilings, and advisory autopilot decisions over the existing transports.
- Retry optional SQLite attachment after a busy open and align in-memory effort ceiling ordering with SQLite.
