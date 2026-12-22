---
bump: patch
---

- Continue the TypeScript port of the `land-check` forge adapter under `engine/src/commands/landing/forge/` (not yet wired into `cli.ts`; the Python command stays authoritative). It adds the texts a landing prints to retry or check the queue by hand: the retry command for each error (`_landing_retry`, `_fresh_receipt`), the status command, the manual queue route with its GitHub status query (`manual_queue`), and the queue checks with the executable adapter's queue confirmation replies (`_forge_queue_check`, `_manual_queue_check`). The GitHub landing now fails the canonical check for a list or dict pull number or base repository name, as Python does, instead of deferring. A differential process test checks 3,800 calls against Python, with Python's CLI parser deciding each namespace (part of `#617`).
