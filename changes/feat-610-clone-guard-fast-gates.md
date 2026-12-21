---
bump: patch
---

- Engine `check:fast-gates` now also runs `tooling/forge-call-guard.ts` and the new AST-based `tooling/clone-guard.ts` in parallel with the existing gates (`#610`). The clone guard fingerprints functions of at least 40 AST nodes and 12 lines with identifiers, spans, comments and type annotations stripped, and fails on a repeat in another file or function with `clone-guard: <fileA>:<line> <-> <fileB>:<line> (<hash>)`. Approved repeats go in `APPROVED_CLONES` by hash with a reason.
