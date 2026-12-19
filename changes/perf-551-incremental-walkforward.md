---
bump: patch
---

- Make `history --calibration --check` walk-forward evaluation incremental (`IncrementalFold`) instead of rebuilding a prefix `Dataset` per timestamp, preserving exact strict cutoff, half-life decay, snapshot/catalog epoch discounting, revert handling, and MNAR unreviewed-`ok` weighting semantics.
