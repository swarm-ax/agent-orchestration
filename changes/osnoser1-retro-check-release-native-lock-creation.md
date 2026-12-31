---
bump: patch
---

- Make native `retro-check --dispatch --release` create the same private SQLite lock as Python and recheck reservations after concurrent writers finish.
