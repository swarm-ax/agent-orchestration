---
bump: patch
---

- Continue the TypeScript port of `land-check` under `engine/src/commands/landing/forge/` (not yet wired into `cli.ts`; the Python command stays authoritative). It adds the merged-result check (`_merged_result_check`): the merged tree from `git merge-tree --write-tree`, its checkout in a temporary directory with Python's git and check environments, the check under the deadline with its last output lines and cause, and a warning for each process the check leaves holding its output. Where node would spawn, decode or clean up otherwise, the check defers. `pyInt` now rejects the separators `\x1c`-`\x1f` as `int()` does and defers past Python's 4,300-digit limit, and the adapter read defers only on keys that are JavaScript array indexes. A differential process test runs 3,000 seeded operations through Python's function and the port on real git repositories, comparing the result and every printed line except the leftover warnings (part of `#617`).
