---
bump: patch
---

- The CI-advisory cache takes a SQLite lock file the engine shares (`<ledger>.ci-advisories.json.lock.sqlite`) instead of a `flock` on `.lock`, and neither Python nor the engine waits for it: when another process holds it, the advisories still print and the cache is left unwritten, so the same advisory can print again on the next call. The merge-review-chain append now waits for the reviews lock the other landing commands hold; before, it took a `flock` on that SQLite file and excluded nothing. An earlier release running beside this one still uses the old `.lock` file, so the two do not exclude each other during an update; the worst case is an advisory printed twice.
