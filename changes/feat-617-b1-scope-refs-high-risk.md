---
bump: patch
---

- Port the `scope` diff budget, commit and range identity, safe-ref checks and the High risk path matcher to TypeScript under `engine/src/commands/review/` on top of the shared `engine/src/core` git and policy helpers (not yet wired into `cli.ts`; the Python commands stay authoritative). Every git call runs with `--no-replace-objects`, so replace refs cannot change the reviewed commit, tree or parents; abbreviated SHAs, annotated tag objects and option-looking refs never resolve as a reviewed commit. Unlike `orch.py scope`, which silently picks one merge base on a criss-cross history, the TypeScript scope fails and lists the merge bases to pass as `--base`. Differential process tests match `orch.py scope`, `_review_commit`, `merge_base`, `diff_matches` and the High risk rules of the repository's own policy files; implementation receipts, the `scope --task` route and typed High risk field validation stay in Python (part of `#617`).
