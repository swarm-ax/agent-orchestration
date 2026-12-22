---
bump: minor
---

- The MCP HTTP route gains a load test (`#624`): `engine/src/mcp/load.process.test.ts` opens 1,000 `subscriptions/listen` streams on a real daemon and asserts a `tools/call` p95 of at most 2 ms (300 calls, 8 in flight) and a daemon `RssAnon` increase of at most 64 MB over the warmed-up baseline. It prints the absolute `RssAnon` and the 300-call simultaneous burst for the record; `engine/src/mcp/README.md` ("Load profile") explains why the absolute 64 MB belongs to the native build (W3-02).
