---
bump: patch
---
- Match Python's snapshot help and common usage errors, support explicit repository and assets paths, and resolve Codex rollout links before deduplication.
- Refuse malformed T3 listing JSON before writing a snapshot.
- Normalize Codex rollouts containing supported Unicode text, including escaped JSON strings.
