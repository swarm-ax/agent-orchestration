---
bump: patch
---

- `board` owner state (`.skill-versions.json` and `.board-nudges.json`) now shares permanent `.lock.sqlite` lock files between TypeScript and Python instead of POSIX `flock`, removing `spawnSync("flock")` from `owner-lock.ts` and protecting both `.lock.sqlite` files and their sidecars in `board --publish` (#618).
