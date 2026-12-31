---
bump: patch
---

- Read `--available @file` natively in `review-round` and `land-check`, with Python's refusals for a missing, unreadable or invalid file.
- Apply the calling harness's `assets.harnesses` overlay to the review options, the `--selection` reads and the worktree advice after a merge.
- Hand `review-round` and `land-check` to Python when a regular `--available @file` is larger than 1 MiB, which Python reads whole.
