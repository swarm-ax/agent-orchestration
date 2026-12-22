---
bump: patch
---

- Add `checkoutGit` to the engine's review-pack Git module: the Git that the TypeScript `land-check` and gate-target ports will use to read the caller's checkout (part of `#617`; nothing calls it yet, and the Python command stays authoritative). Like Python's `core._git`, it keeps the caller's whole environment and Git config, so `url.*.insteadOf`, `safe.directory` and includes apply. It always passes `--no-replace-objects`, `core.fsmonitor=false` and `core.hooksPath=/dev/null`, and sets `GIT_NO_LAZY_FETCH=1`, `GIT_OPTIONAL_LOCKS=0` and an empty `GIT_ALLOW_PROTOCOL`. So a read never swaps a replaced commit, runs an fsmonitor program or a hook, opens a transport or refreshes the index. An expired deadline returns code 124 without starting Git. The strict review-pack context, its knob matrix and every review-pack result are unchanged. A process test compares `checkoutGit` against Python's `core._git` on one temporary repository.
