import assert from "node:assert/strict";
import { test } from "node:test";

import { statusLockTimeoutMs } from "./status.ts";

for (const [seconds, milliseconds] of [
  ["1.001", 1001],
  ["2.01", 2010],
] as const) {
  void test(`status lock wait converts ${seconds} seconds to ${milliseconds} milliseconds`, () => {
    assert.equal(statusLockTimeoutMs(seconds), milliseconds);
  });
}

void test("invalid or unrepresentable status lock waits use the default", () => {
  for (const value of [undefined, "", "-1", "Infinity", "0.0001", "10000000000000"]) {
    assert.equal(statusLockTimeoutMs(value), undefined, String(value));
  }
});
