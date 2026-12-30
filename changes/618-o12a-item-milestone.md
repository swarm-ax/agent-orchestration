---
bump: patch
---

- engine (`item lifecycle`): apply single-event verified milestone events natively (unsettled `request_id` dispatch assignment, `asked_at`/`rejected_decisions`, `supervision.report_progress`, replay idempotency/mismatch, done-item refusal, pre-write receipt durability, and `milestone-conflict` gate holds with read-only `#3000` lock/index preflight via `deferOnUnsafeLock` and `precheckStrictGateIndex`; Part of #618).
