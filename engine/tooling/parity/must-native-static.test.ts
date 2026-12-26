import assert from "node:assert/strict";
import test from "node:test";
import { NODE_SLICES } from "../../src/slice-router/router.ts";
import { readGaps, readRows } from "./must-native.ts";

void test("handled rows excluded from native have a gap", () => {
  const rows = [...readRows(), { args: ["review-round", "--new-form"], expect: "handled" }];
  const gaps = new Set(readGaps().map((gap) => JSON.stringify(gap.args)));
  const missing = rows.filter((row) => row.expect.startsWith("handled") && NODE_SLICES.includes(row.args[0] ?? "") && !gaps.has(JSON.stringify(row.args)));
  assert.deepEqual(missing, []);
});
