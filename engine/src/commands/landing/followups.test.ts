import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml } from "../../core/yaml.ts";
import { planFollowups } from "./followups.ts";

void test("a reset on the configured cutoff blocks landing and tracks its exact timestamp", () => {
  const ref = "task-1";
  const assets = parseYaml(`preferences: {land_hold_hours: 2}
followups:
  - {kind: resume, ref: task-1, needs: "!alpha/T2"}
providers:
  - {id: pool-a, family: beta, status: exhausted, exhausted_until: "2026-12-26T08:00:00-05:00"}
`);
  const catalog = parseYaml("models:\n  - {id: model-x, family: beta, scores: {high: 90}}\n");
  assert.ok(assets instanceof Map);
  assert.ok(catalog instanceof Map);
  const a = { ref, risk: "high" };
  const plan = planFollowups({
    a,
    replay: a,
    assets,
    catalog: () => catalog,
    item: null,
    linked: [],
    policy: { repo: "demo", aliases: new Map() },
    now: { ms: Date.parse("2026-12-26T11:00:00Z"), offsetMinutes: 0 },
  });
  assert.equal(plan.reason, "review-followup-reset");
  assert.equal(plan.blockingInputs[0]?.[1], "2026-12-26T08:00:00-05:00");
  assert.equal(plan.action?.includes("08:02:00-05:00"), true);
});
