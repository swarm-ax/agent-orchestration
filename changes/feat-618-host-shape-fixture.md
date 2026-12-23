---
bump: patch
---

- Added a synthetic host-shape fixture and a must-answer test for the TypeScript engine (`#618`): each command form is marked `handled` or `deferred: <guard>`, and a change in either direction fails the test until its row is flipped.
