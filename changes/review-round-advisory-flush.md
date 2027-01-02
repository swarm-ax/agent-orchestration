---
bump: patch
---

- Flush buffered `shadow_match` advisory lines before exiting on thrown non-deferral errors (`PyValueError`, `SkillVersionHold`, and ledger/IO errors) in native `review-round` and `review-round --cap`, avoid premature `precheckRecord` value errors before `reviewRows` emits advisories, wire `shadowMatch` into correction ports, and re-namespace local/claim shadow targets to `row.repo` for `author`/`checkout`/`binding` readers to match Python's `change.target(namespace)`.
