---
bump: patch
---

- Continue the TypeScript port of the `land-check` forge adapter under `engine/src/commands/landing/forge/` (not yet wired into `cli.ts`; the Python command stays authoritative). It adds the status snapshot read (`_status_snapshot`) with its policy blob facts (`policy_blob_digest`, `policy_blob_oid_from_graphql`, `base_tip_oid_from_graphql`), the closing issue references (`github_closing_issues`) and the check rollup (`_check_contexts`). Each query is the exact text Python sends, a field GitHub omits fails closed with the error Python raises, and a value only Python could decide defers. A differential process test checks about 4,300 calls against Python. They include every snapshot and closing reference call that `orch_landing`'s tests send to their gh doubles (part of `#617`).
