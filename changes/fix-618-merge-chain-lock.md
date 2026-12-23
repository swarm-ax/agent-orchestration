---
bump: patch
---

- The merge-review-chain append waits for the reviews lock (`<ledger>.reviews.lock.sqlite`) the other landing commands hold; before, it took a `flock` on that SQLite file and excluded nothing, so a chain row could be appended while another command held the lock. An earlier release running beside this one has the same gap it always had, so the two do not exclude each other during an update.
