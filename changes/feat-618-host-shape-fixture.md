---
bump: patch
---

- Added a synthetic host-shape fixture and a must-answer test for the TypeScript engine (`#618`): each command form is marked `handled`, `handled: refusal` or `deferred: <guard>` with its soak stage, and a change in any direction fails the test until its row is flipped.
