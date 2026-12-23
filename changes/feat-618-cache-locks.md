---
bump: patch
---

- The CI-advisory cache takes a SQLite lock file the engine shares (`<ledger>.ci-advisories.json.lock.sqlite`) instead of a `flock` on `.lock`, and the engine waits for it at most 30 s like Python. The merge-review-chain append now waits for the reviews lock the other landing commands hold; before, it took a `flock` on that SQLite file and excluded nothing. An earlier release running beside this one still uses the old `.lock` file, so the two do not exclude each other during an update; the worst case is an advisory printed twice.
