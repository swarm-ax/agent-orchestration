---
bump: patch
---

- Every release now uses pull-on-turn: `tools/repo.py release` pushes no `release notice:` lines, and the supervision guide no longer tells maintainers to forward them. A breaking release prints one note; owners pick the update up with `orch.py board --mine <thread>` after updating the skill.
