// Autonomous unit tests for `review-identity.ts` (`reviewReport` stored predicate).
import assert from "node:assert/strict";
import { test } from "node:test";

import { reviewReport } from "./review-identity.ts";

void test("stored report predicate accepts existing URL schemes including credentials and queries", () => {
  for (const value of [
    "https://github.com/o/r/pull/1#issuecomment-9",
    "https://user:old@example.invalid/r?old=1",
    "t3://thread/1",
    "file:///tmp/report",
  ]) {
    assert.equal(reviewReport(value), true, value);
  }
  for (const invalid of ["", "not-a-url", "https://example.invalid/has space", null, 42]) {
    assert.equal(reviewReport(invalid), false, String(invalid));
  }
});
