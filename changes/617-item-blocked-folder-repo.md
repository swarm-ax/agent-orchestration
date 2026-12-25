---
bump: patch
---

- The engine now answers `item` when the blocked or needs-owner advisory needs a repository name outside a git checkout and the plan has no `Repo:` field. Like Python, it takes the folder's `Repo-name`, else the folder's name without `.git`. For a folder named like a worktree with no alias, it uses `--repo unknown`. A global `remote.origin.url`, a folder inside a git folder, or a folder name that is not plain still goes to Python (`#617`).
