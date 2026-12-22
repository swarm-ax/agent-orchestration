---
bump: patch
---

- Port the pure `review-round` rules to TypeScript under `engine/src/commands/review/` (not yet wired into `cli.ts`; the Python command stays authoritative): the adjudicated finding-count projection, round numbering by patch, hygiene and cap rows with the ordinary budget, the outcome of a recorded review row, the run identity with its percent decodes, the recorded row shape, and the `--resolves` source, target and issue checks with Python's exact messages. Differential process tests compare more than 8,000 operations on a fresh corpus of escapes, separators and round boundaries with the Python oracle (part of `#617`).
