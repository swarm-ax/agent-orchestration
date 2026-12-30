import assert from "node:assert/strict";
import { test } from "node:test";

import type { JsonObject } from "./ports.ts";
import { landingHighRisk } from "./risk.ts";
import { LandingError } from "./stop.ts";

void test("malformed risk rules and auto-activation exclusions never clear the landing", () => {
  const auto = [{ kind: "class", value: "auto-activating" }];
  const cases: JsonObject[] = [
    { "High risk": "glob" },
    { "High risk": [null] },
    { "High risk": [{ kind: "unknown", value: "*" }] },
    { "High risk": auto, "Review-options": true },
    { "High risk": auto, "Review-options": { auto_activating_exclude: [42] } },
  ];
  for (const policy of cases)
    assert.throws(
      () => landingHighRisk({}, () => assert.fail("unexpected git read"), policy),
      LandingError,
    );
});
