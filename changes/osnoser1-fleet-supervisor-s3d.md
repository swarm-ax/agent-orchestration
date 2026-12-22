---
bump: patch
---

- Fleet supervisor, slice S3d (`#615`): the local tick and the fleet supervisor are replayed against `orch.py tick` on recorded scenarios, edge cases and seeded fleets of 0 to 100 repositories. Per tick, both sides must name the same recipients and notice kinds, agree on quiet versus non-quiet, and persist the same claim map.
- The intended differences are asserted and listed in `docs/agents/fleet-supervisor.md`, together with the 100-repository size and latency measurement and the generic cutover from an LLM-driven tick. The default digest is 5620 bytes; the tick text an LLM routine read was 65268 bytes in one run, a size that varies with the temp path.
- The supervision reference gains a "Local supervisor" section: running `supervise` in the turn that delivers, the pulled digest, the timer (only where the outbox is forwarded), the kill switches and the exit codes.
- The docs tell the operator to pass the same `--scheduler` to `timer install` and `timer uninstall`, and to confirm the removal with the scheduler's own listing: it must exit 0 and show no `ao-supervision` line. `timer uninstall` itself is unchanged.
