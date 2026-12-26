---
bump: patch
---
- Python and the engine share a SQLite lock for `assets.yaml` so concurrent updates preserve both writers' changes.
