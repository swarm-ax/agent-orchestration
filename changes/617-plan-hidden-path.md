---
bump: patch
---

- The engine now answers `item`, `plan close`, `plan reopen`, `pause` and `resume` for a plan path with a hidden segment, such as a plan given by its full path under `~/.config`, or a hidden plan file. Before, these went to Python. A `.`, `..`, empty or `~` segment still goes to Python (`#617`).
