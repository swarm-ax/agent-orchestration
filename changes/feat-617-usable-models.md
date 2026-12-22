---
bump: minor
---

- `engine/src/reviewer-selection/` ports `usableModels` (#617), the last function of the reviewer-selection port: the offered models that may review, from quota state, policy, locks, emergency cost and effort availability, differentially tested against `_usable_review_models`. Non-empty `approved_emergency` and fast service tiers raise `Defer`, so Python decides them. Nothing calls the module yet.
