---
bump: minor
---

- Add multi-repo batched GraphQL observer (`BatchObserver`) with freshness-critical (`land-check` conditional 304 revalidation) vs aged-cache (`board`) modes, W2-23 #17 monotonic transition cursor and `{ requiresResponse: false, requestsWork: false }` informational envelopes, zero-API-call open-PR file overlap detector (`detectPrOverlaps`), additive daemon RPC routes (`daemon.forge.cursor.get`, `daemon.forge.cursor.advance`, `daemon.forge.overlap`), and optional observer-cache read hook in `orch_item_refs.py` (#607, #610).
