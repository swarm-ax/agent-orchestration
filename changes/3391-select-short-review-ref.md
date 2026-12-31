---
bump: patch
---

- `select` for a reviewer refuses a `--ref` that names no verified repository (`#N`, `N`, `PR-N`, `name#N`), writes nothing and prints the same command with the full ref the checkout's remotes prove, or with a local label and a form for a pull request when no remote names the repository. `review-round --selection` could never bind a review selected that way. An item that already has review rounds under the short ref goes on as before (part of #3391).
- Refusals of a flattened `--ref` print a command that runs when an argument cannot be shown: a variable stands in for it, and the action says which argument to set it to.
