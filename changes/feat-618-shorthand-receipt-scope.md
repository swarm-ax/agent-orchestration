---
bump: patch
---

- The TypeScript `dispatch-check --selection` now refuses a bare-label (`#N`) select receipt that is bound with another `--ref` or from another repository, with Python's `pass the same --ref and repository used for select` and exit 1 (part of `#618`). A different `--ref` is refused without reading the checkout. The same `--ref` compares the repository the way `log` derives it (`Repo-name`, else a plain `origin` URL). The port hands the command back to Python, with nothing written, when the repository cannot be derived exactly (outside a checkout, an odd name or remote, `ledger.repo_aliases`), and when Python would read more state before this check: review rounds or caps on the ledger, an orchestrator receipt or a receipt with a reviewed range. `engine/src/slice-router/slice-a.ts` now hands `dispatch-check` the caller's environment for git.
