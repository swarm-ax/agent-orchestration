---
bump: patch
---

- `select` for a reviewer refuses a `--ref` that names no verified repository (`#N`, `N`, `PR-N`, `name#N`), writes nothing and prints the same command with the full ref the checkout's remotes prove. `review-round --selection` could never bind a review selected that way. An item that already has review rounds under the short ref goes on as before (part of #3391).
