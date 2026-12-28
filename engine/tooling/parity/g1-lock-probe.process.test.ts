import assert from "node:assert/strict";
import test from "node:test";

import { runProbe } from "./g1-lock-probe.ts";

for (const fixture of ["select", "dispatch-check"] as const) {
  await test(`G1-lock contention probe passes with 0 invalidations/defers/retries on ${fixture}`, async () => {
    const report = await runProbe(fixture, 300);
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.invalidations, 0);
    assert.equal(report.defers, 0);
    assert.equal(report.retries, 0);
    assert.ok(report.lockHoldMs < 20, `expected lockHoldMs < 20, got ${report.lockHoldMs}`);
  });
}
