---
bump: patch
---

- Remove the temporary swarmready#566 idempotency mismatch workaround now that @swarm-ax/swarmready-tools@0.6.0 excludes actor from the put fingerprint. Real mismatches report `evidence: store command failed (exit N)` without writing a receipt.
