---
bump: patch
---

- Read `--available @file` natively in `review-round` and `land-check`, with Python's refusals for a missing, unreadable or invalid file.
- Apply the calling harness's `assets.harnesses` overlay to the review options, the `--selection` reads and the worktree advice after a merge.
- Hand `review-round` and `land-check` to Python when `--available @file` names a device, a pipe or a file larger than 1 MiB.
