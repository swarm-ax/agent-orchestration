---
bump: patch
---

- Continue the TypeScript port of the `land-check` forge adapter under `engine/src/commands/landing/forge/` (not yet wired into `cli.ts`; the Python command stays authoritative). It adds the GitHub landing operations (`github_landing`): the read, status and queue operations and the refused direct merge, with the target and canonical repository checks, the base branch ref read through Python's `quote`, and the range check. It also adds the enqueue (`_enqueue`): the required checks, linked issues, base tip and policy blob read at the exact head, the caller's `verify_base` and `before_mutate` holds, the deadline, and the `enqueuePullRequest` mutation. Each failure raises the class and text Python raises, named after the read in flight. A differential process test checks 3,456 calls against Python. They include every `github_landing` call that `orch_landing`'s tests make, recorded with the gh runs each one read (part of `#617`).
