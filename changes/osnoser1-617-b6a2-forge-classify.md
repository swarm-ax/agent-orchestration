---
bump: patch
---

- Continue the TypeScript port of the `land-check` forge adapter under `engine/src/commands/landing/forge/` (not yet wired into `cli.ts`; the Python command stays authoritative). It adds the queue rejection classifier (`adapter_queue_rejected`, `is_pending_checks_rejection` and their helpers), the one-line texts holds show for forge and adapter failures, and the required-check holds (`adapter_required_checks`, `check_adapter_pending`, `_manual_check_route`). The JSON reader now defers on a surrogate pair split between a literal and an escape. A differential process test checks about 19,000 calls against Python, including every call `orch_landing`'s tests make to these functions (part of `#617`).
