---
bump: patch
---

- Maintainers can count the `hybrid` shadow comparison toward the cutover thresholds with `node engine/tooling/shadow-counts.ts` (`#618`), and replay earlier write-free calls offline with `--replay FILE`. The record now marks listed calls that were `paused` or `sampled-out`. `policy`, `item ready` and `item handoff` are compared one call in ten, and a comparison pauses only after three engine runs in a row that were over 250 ms and slower than Python.
