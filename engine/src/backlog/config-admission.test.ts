import assert from "node:assert/strict";
import { test } from "node:test";

import {
  admitBacklogConfig,
  backlogPreferences,
  priorityConfig,
  promotionConfig,
} from "./config.ts";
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

void test("admission defers alias keys that Python casefolds differently", () => {
  for (const [alias, name] of [
    ["\u017fkill", "skill"],
    ["glo\u00df", "gloss"],
  ] as const) {
    const source = `preferences:\n  ledger:\n    repo_aliases: {"${alias}": other}\n  retro:\n    upstream_auto: [acme/${name}]\n`;
    assert.throws(() => admitBacklogConfig(source), UnsupportedBacklog);
  }
});

void test("admission defers very deep YAML before parsing it", () => {
  const flow = `preferences: ${"[".repeat(100_000)}0${"]".repeat(100_000)}\n`;
  const items = `preferences:\n  ${"- ".repeat(100_000)}0\n`;
  const block = Array.from({ length: 200 }, (_, level) => `${" ".repeat(level)}x:`).join("\n");
  for (const source of [flow, items, block])
    assert.throws(
      () => admitBacklogConfig(source),
      new UnsupportedBacklog("configuration nesting is too deep"),
    );
});

void test("the depth bound stays in admission: brackets in a comment do not refuse the B2 readers", () => {
  const source = `preferences: {priority: {enabled: false}}\n# ${"[".repeat(127)}\n`;
  assert.equal(promotionConfig(source).config.enabled, false);
  assert.equal(priorityConfig(source).enabled, false);
  assert.doesNotThrow(() => backlogPreferences(source));
  assert.throws(() => admitBacklogConfig(source), UnsupportedBacklog);
});
