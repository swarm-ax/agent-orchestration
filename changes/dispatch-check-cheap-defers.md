---
bump: patch
---

- Move pure `dispatch-check` defer checks (invalid `--ledger` path, non-ASCII `--ref`, malformed `--now`, non-ASCII `--selection` when `--ref` is not blank/non-printable, `orchestrator` receipts before `shorthandScope`, and mismatched `row.ref`/invalid `--worker-run` before `subjectOf`/`localSubjectOf`) earlier so they defer without reading the ledger, policy, assets, plans, or git while keeping Python-equal refusal ordering intact for `--observed`, `--resumed`, and `--role orchestrator` (Part of `#618`).
