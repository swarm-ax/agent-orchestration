---
bump: patch
---
- Preserve JSON-RPC Invalid Request errors with a null ID when daemon requests have malformed headers. A lost reply after a valid mutation on the internal TypeScript backend still prevents automatic retry.
