---
bump: patch
---

- The CI-advisory cache and the forge cache (board, item refs, issue flow) take SQLite lock files the engine shares (`<cache>.lock.sqlite`) instead of `flock` on `<cache>.lock`, and `board --publish` refuses to overwrite them. The merge-review-chain append now waits for the reviews lock the other landing commands hold; before, it took a `flock` on that SQLite file and excluded nothing. An earlier release running beside this one still uses the old `.lock` files, so the two do not exclude each other during an update; the worst case is an advisory printed twice or one extra forge read.
