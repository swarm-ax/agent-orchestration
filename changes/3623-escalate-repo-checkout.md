---
bump: patch
---

- Native `escalate` takes a `--repo` value that names a directory as the checkout, as Python does: its name, remotes and policy decide the call, and the review cap command repeats it. It used to take the path for the repository's name, and could record a pull request as proven by a remote of another folder. A number whose identity cannot be proven at its review cap now holds every role, an orchestrator too. The review cap command also repeats `--assets` and `--catalog` as typed, with or without `--repo`; it used to leave them out, so the cap could be recorded in another ledger (Part of #3623).
