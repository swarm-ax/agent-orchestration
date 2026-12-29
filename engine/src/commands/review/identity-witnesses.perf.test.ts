import assert from "node:assert/strict";
import { test } from "node:test";

import { derive } from "../shared/identity-sources.ts";
import { classifySpelling } from "./identity-witnesses.ts";
import { asPyRow } from "./round-scope.ts";

const prefix = "a".repeat(64);

void test("long internal separators and dashes finish within one second", () => {
  const start = performance.now();
  assert.deepEqual(classifySpelling("/".repeat(50_000) + "x///").parts, ["x"]);
  const raw = "x" + "-".repeat(50_000) + "y";
  const req = derive(asPyRow({}), () => undefined, { raw });
  const cand = derive(asPyRow({ ref: prefix }), () => undefined);
  assert.equal(
    req.keys.some((k) => cand.keys.includes(k)),
    false,
  );
  // timing-exception: no-wall-clock-assertions #2231 Guard witness matching on pathological spellings against superlinear work.
  assert.ok(performance.now() - start < 1000);
});
