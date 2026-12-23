// Python's int() as the review reports and the CI advisory cache limit read it (`pyInt`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer, pyInt } from "./report-text.ts";

void test("pyInt strips only the spaces int() strips: \\x1c to \\x1f are a ValueError", () => {
  assert.equal(pyInt(" \t\n\v\f\r12\r\f\v\n\t "), 12);
  assert.equal(pyInt("\u00a0-1_0\u3000"), -10);
  for (const text of ["\x1c1", "1\x1d", "\x1e 1", "1 \x1f", "\x1c\u00a01", "\x1c\u0661", "1 2", ""])
    assert.equal(pyInt(text), undefined, JSON.stringify(text));
  assert.throws(() => pyInt("\u0661"), Defer);
});

void test("pyInt defers past the 4,300 digits int() reads by default", () => {
  assert.equal(pyInt(`${"0".repeat(4299)}1`), 1);
  assert.equal(pyInt(`-${"0_".repeat(4299)}1`), -1);
  assert.equal(pyInt(`+${"0".repeat(4299)}1`), 1);
  assert.throws(() => pyInt(`${"0".repeat(4300)}1`), Defer);
  assert.throws(() => pyInt(` +${"0_".repeat(4300)}1 `), Defer);
});
