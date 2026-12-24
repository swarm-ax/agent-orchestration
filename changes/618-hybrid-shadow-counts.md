---
bump: patch
---

- Maintainers can count the `hybrid` shadow comparison toward the cutover thresholds with `node engine/tooling/shadow-counts.ts` (`#618`), and replay earlier write-free calls offline with `--replay FILE`. The record now marks listed calls that were `paused` or `sampled-out`. Until a form is proven (50 comparisons with 0 differences, a list in the code), Python answers all its calls and every one is compared; `AO_ENGINE_SHADOW=N` samples only proven forms, where `policy`, `history` and the `item` forms default to one call in ten. A comparison pauses only after three engine runs in a row that were over 250 ms and slower than Python.
