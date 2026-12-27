import assert from "node:assert/strict";
import test from "node:test";

import { overlapping } from "./glob-overlap.ts";

await test("a lookup among 1,000 leases stays cheap", () => {
  const leases = Array.from({ length: 1000 }, (_, at) => `pkg${at % 50}/src/mod${at}/**`);
  const started = performance.now();
  for (let round = 0; round < 20; round++) overlapping("pkg7/src/**/x.ts", leases);
  // timing-exception: no-wall-clock-assertions #623 Keep repeated overlap lookups among 1,000 leases within their latency budget.
  assert.ok((performance.now() - started) / 20 < 50);
});
