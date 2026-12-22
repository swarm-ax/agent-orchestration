---
bump: patch
---

- Harden `engine/src/plan-catalog/lock.ts` (`#617`, follow-up to `#861`): open `<plan>.items.lock` atomically with `O_RDWR | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK` and mode `0o666`, verify `fstatSync(fd).isFile()` with `closeSync(fd)` in `finally`, check lock identity with `lstatSync`, accept an optional `env` parameter (defaulting to `process.env`), resolve `python3` only from absolute entries in `env.PATH` before creating the lockfile, and pass only absolute `PATH` entries to the `flock` helper. Replace the `bigint[]` `.join(":")` call in `engine/src/plan-catalog/files.ts` with a template string to clear `scriptc` `SC1090`.
