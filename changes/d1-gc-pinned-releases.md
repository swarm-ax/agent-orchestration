---
bump: patch
---

- `orch gc` and the collection after each install now keep any engine release that a skill folder recorded by the launcher (`skill.*` beside the binary) still pins in its `scripts/engine.txt` (links followed as the launcher follows them), however old. A record whose folder is gone or pins another release protects nothing and is deleted with its release; a release that holds a record is no longer ignored forever.
