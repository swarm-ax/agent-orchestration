---
bump: patch
---
- Unify Git state environment variable classification in `engine/src/core/git-exec.ts` (`isGitStateEnv`, `hasDroppedGitStateEnv`), reuse it in `git-watch.ts`, and move `log-repo.ts`, `checkout.ts`, `history-assets.ts`, `shorthand-scope.ts`, and `usage.ts` to it so benign harness `GIT_*` variables no longer trigger unnecessary Python defers (Part of #618).
