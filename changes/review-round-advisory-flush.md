---
bump: patch
---

- Flush buffered `shadow_match` advisory lines before exiting on thrown non-deferral errors (`PyValueError`, `SkillVersionHold`, and ledger/IO errors) in native `review-round` and `review-round --cap`, avoid premature `precheckRecord` value errors before `reviewRows` emits advisories, and wire `shadowMatch` into correction ports for both paths with zero ledger writes on early exits.
