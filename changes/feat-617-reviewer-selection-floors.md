---
bump: minor
---

- `engine/src/reviewer-selection/` also ports `exposedModels`, `authorFloor`, `reviewerComplexity` and `reviewerFloor` (#617): the offered-model list and the reviewer floor for a task or an author's tier, differentially tested against the Python originals. A provider with `aliases` or two pools with the same ID raise `Defer`, so Python decides them. Nothing calls the module yet.
