---
bump: patch
---

- Continue the TypeScript port of `land-check` under `engine/src/commands/landing/forge/` (not yet wired into `cli.ts`; the Python command stays authoritative). It adds the checkout's forge remotes (`_landing_remote_repo`, `fetch_repositories`, `_checkout_forge_remotes`): the repository each remote URL names, in the URL or scp form, for the checkout's remotes that name the item's repository. It also adds the advertised head (`_advertised`'s `git ls-remote --symref -- <remote> HEAD` read), with the production `lsRemote` and `forgeRemotes` ports `land-check`'s fact reader calls. Where Python's version, its Unicode tables or its integer digit limit decide a URL, and where node would pass or decode a remote otherwise, the port defers. A differential process test compares 3,000 seeded remote URLs with Python's function, then compares 60 seeded checkouts' real remotes and the advertised head of real and fake remotes (part of `#617`).
