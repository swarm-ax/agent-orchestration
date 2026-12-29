---
bump: patch
---

- Native `scope` clears the remaining unrelated historical ledger blocker classes (rows without `ref`/`repo` or with `ref: null`, long unrelated labels `>= 64` characters, unrelated `unverified` rows with empty `item_id`, non-overlapping `review-cap`/local/legacy plan rows, and same-PR non-implementation verified or unlinked unverified receipt rows) while keeping colliding rows deferred without writing (#618).
