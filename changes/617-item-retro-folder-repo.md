---
bump: patch
---

- The engine now answers `item` when a done transition outside a git checkout needs the retro advisory's repository and the plan has no `Repo:` field. Like Python, it takes the folder's `Repo-name`, else the folder's name without `.git`, and prints no advisory for a folder named like a worktree that has no alias (`#617`).
- The engine now refuses an `item` row the plan does not hold with Python's message and exit code 1, when the selector is ID-shaped and has no `--new`, or is a generated `i-xxxxxxxx` ID. A missing row asked for by a title without `--new`, which Python adds, still goes to Python (`#617`).
- The engine now reads a lone `-` as an `item --ref` value, as argparse does. A lone `-` for any other flag still goes to Python (`#617`).
