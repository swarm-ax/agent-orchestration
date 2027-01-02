---
bump: patch
---

- Native `escalate` takes a `--repo` value that names a directory as the checkout, as Python does: its name, remotes and policy decide the call, and the review cap command repeats it. It used to take the path for the repository's name, and could record a pull request as proven by a remote of another folder. A number whose identity cannot be proven at its review cap now holds every role, an orchestrator too (Part of #3623).
