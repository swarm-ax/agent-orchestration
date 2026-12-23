---
bump: patch
---

- Continue the TypeScript port of `land-check` under `engine/src/commands/landing/` (not yet wired into `cli.ts`; the Python command stays authoritative). It adds `readLandingRange`, Python's `_read_landing_range`: the live range a landing reads from the forge, checked against the checkout's forge remotes, the one-call GitHub state or the executable adapter's admission, and `--ref`. A failed read keeps its error, and a retryable one names its retry. The forge read, the remotes, the one-call flow and GitHub's closing issues are ports. The read works on a copy of the namespace, so a read that defers to Python leaves it as it was. A differential compares 4,000 seeded one-call and receipt reads with Python's function (part of `#617`).
