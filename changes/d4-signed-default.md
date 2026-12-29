---
bump: minor
---

- `scripts/orch` resolves the signed engine of the skill folder by default, and the skill no longer ships `engine.txt`, `engine-node.txt` or `engine.mjs`. The first install requires Node 18 or later; a cached engine runs without Node, Python or a network. Set `AO_ENGINE_FINGERPRINT=0` to turn the signed lookup off. Without Node 18, no background install starts, and `scripts/orch check` prints the `action:` line. `AO_ENGINE_FINGERPRINT=require` never runs an `engine.txt` engine.
