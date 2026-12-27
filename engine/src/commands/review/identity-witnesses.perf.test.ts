import assert from "node:assert/strict";
import { test } from "node:test";

import { classifySpelling, discoverRowKeys, sharesDirectWitness } from "./identity-witnesses.ts";

const prefix = "a".repeat(64);

void test("long internal separators and dashes finish within one second", () => {
  const start = performance.now();
  assert.deepEqual(classifySpelling("/".repeat(50_000) + "x///").parts, ["x"]);
  const raw = "x" + "-".repeat(50_000) + "y";
  assert.equal(
    sharesDirectWitness(
      discoverRowKeys({}, raw),
      discoverRowKeys({ ref: prefix }),
      "review-round",
      prefix,
      raw,
    ),
    false,
  );
  // timing-exception: no-wall-clock-assertions #2231 Guard witness matching on pathological spellings against superlinear work.
  assert.ok(performance.now() - start < 1000);
});
