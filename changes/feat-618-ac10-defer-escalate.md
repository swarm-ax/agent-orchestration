---
bump: patch
---

- `defer` and `escalate` answer their read-only refusals in the engine over a plain `assets.yaml`, with no ledger, plans or local catalog beside it (part of `#618`): `defer`'s argument refusals, and `escalate`'s unreadable `--available` or `--current`, missing role flags and a `--current` rung discovery does not offer. Every gate verdict and escalation decision still runs in Python, which records it.
