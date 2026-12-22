---
bump: patch
---

- Fleet supervisor, slice S3d (`#615`): the local tick and the fleet supervisor are replayed against `orch.py tick` on recorded scenarios, edge cases and seeded fleets of 0 to 100 repositories. Per tick, both sides must name the same recipients and notice kinds, and agree on quiet versus non-quiet.
- The intended differences are asserted and listed in `docs/agents/fleet-supervisor.md`, together with the 100-repository token and latency measurement and the generic cutover from an LLM-driven tick. The default digest is about 2.3k tokens; the tick text an LLM routine read was about 18.4k.
- The supervision reference gains a "Local supervisor" section: running `supervise` in the turn that delivers, the pulled digest, the timer (only where the outbox is forwarded), the kill switches and the exit codes.
- `timer uninstall` now exits 1 with one `error:` line per other scheduler that still holds a marked timer, naming the `--scheduler` rerun. Before, a timer installed with systemd and uninstalled where cron was detected (or passed) printed `unchanged: cron timer`, exited 0 and stayed installed.
