---
bump: patch
---

- The forge cache, the skill-version notes, the board nudge state, the report lock and the idempotency receipts take two locks, in this order: the `flock` file earlier releases use, then a SQLite lock file beside it (`<file>.lock.sqlite`, or `<receipt lock>.lock.sqlite`) that the engine will share. A process of this release waits for an earlier release and for an engine writer, and the three exclude each other. An earlier release running beside this one takes only the `flock`, so while both run the SQLite lock file adds nothing for it; update every copy before the engine starts writing these files. A SQLite lock that stays busy for 30 s fails the command with the same `OSError` an unusable lock file already gave, and the receipt sweep treats it as "not acquired". `board --publish` also refuses the new lock file names.
