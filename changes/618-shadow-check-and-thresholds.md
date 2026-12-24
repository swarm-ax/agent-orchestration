---
bump: patch
---

- The `hybrid` shadow comparison now also compares `check` (`#618`); Python still answers it. `engine/tooling/shadow-counts.ts` applies one threshold to every compared form (no difference, and 50 matching runs or a match for every argument set `--replay` saw) instead of a stage 2 total of 300, and takes `--since <ISO time>` to ignore older records.
