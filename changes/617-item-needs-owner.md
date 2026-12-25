---
bump: patch
---

- The engine now answers `item --needs-owner TEXT`, as Python does. It sets Needs owner to `yes: TEXT` and adds the Asked at and Rejected decisions columns when the plan lacks them. It stamps Asked at with the local time that `--now` or the host gives, clears the rejected decisions, and runs the blocked advisory, followed by the retro advisory when the row turns done. A row that already asks the same question keeps its stamp, and a state change that takes a done row asking a question out of done stamps it again. `--needs-owner` given beside `--no-needs-owner` still goes to Python (`#617`).
