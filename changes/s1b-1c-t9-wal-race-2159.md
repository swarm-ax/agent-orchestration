---
bump: patch
---

- Wait for concurrent lineage store creation and WAL migration within the configured busy timeout. Only writers can recover an interrupted switch from an empty database.
