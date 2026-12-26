import assert from "node:assert/strict";
import { test } from "node:test";

import { backlogPreferences, priorityConfig } from "./config.ts";
import matrix from "./fixtures/config-admission.json" with { type: "json" };
import { UnsupportedBacklog } from "./identity.ts";

function read(syntax: string, field: string, source: string): unknown {
  if (syntax === "yaml" && field !== "bands") {
    const config = backlogPreferences(source);
    if (field === "ttl") return config.forgeCacheTtlSeconds;
    if (field === "batch") return config.forgeBatchSize;
    return config.threshold;
  }
  const config = syntax === "json" ? priorityConfig("", source) : priorityConfig(source);
  return {
    enabled: config.enabled,
    default_reach: config.defaultReach,
    skill_reach: config.skillReach,
    thresholds: config.thresholds,
  };
}

for (const fixture of matrix) {
  void test(`${fixture.syntax} ${fixture.field}: ${fixture.name}`, () => {
    const source = fixture.source.replaceAll("{long}", "9".repeat(4301));
    if (fixture.admit)
      assert.deepEqual(read(fixture.syntax, fixture.field, source), fixture.python);
    else assert.throws(() => read(fixture.syntax, fixture.field, source), UnsupportedBacklog);
  });
}
