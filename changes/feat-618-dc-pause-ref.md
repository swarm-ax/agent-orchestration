---
bump: patch
---
- The native `dispatch-check` now answers, instead of falling back to Python, for a ref that names no number and is no plain label (for example `123-my-task`), when no paused plan spells it.
