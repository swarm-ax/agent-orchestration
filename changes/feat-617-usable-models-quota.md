---
bump: minor
---

- `engine/src/reviewer-selection/` ports the quota and model-policy helpers that `usableModels` builds on (#617): `parseTime`, `scopeState`, `providerState`, `modelLock`, `modelGroup`, `modelPolicy`, `avoidMatch` and `effortsEntry`, differentially tested against the Python originals. Timestamps in an unusual form and non-text values raise `Defer`, so Python decides them. Nothing calls the module yet.
