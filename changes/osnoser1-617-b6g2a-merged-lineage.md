---
bump: patch
---

- Continue the TypeScript port of `land-check` under `engine/src/commands/landing/forge/` (not yet wired into `cli.ts`; the Python command stays authoritative). A new `LineageRecorder` records a merged PR's lineage in the state store when land-check confirms the merge, under the `repo` and `ref` of the review round it accepted at the merged head, so the closing seals the certified blobs that round left pending and a follow-up PR starts from it. Recording is best-effort: a refused, broken or failing store, a failed `git` call or an invalid head prints one note and never changes the exit code, and a replay of the recorded head writes nothing (part of `#617`).
