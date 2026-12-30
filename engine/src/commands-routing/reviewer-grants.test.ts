// The grant shapes Python would drop or read another way, which the assets check of a sandboxed host
// need not let through.
import assert from "node:assert/strict";
import test from "node:test";

import type { YamlValue } from "../core/yaml.ts";
import { emergencyGrants } from "./reviewer-grants.ts";
import { guarded, handled } from "./types.ts";

const catalog = new Map([["models", [new Map([["id", "big"]])]]]);
const call = { complexity: "standard", risk: "low", now: { ms: 0, offsetMinutes: 0 } };
const when = (name: string, listed: YamlValue) => new Map([[name, listed]]);

function refusal(entry: Map<string, YamlValue>): string | undefined {
  const preferences = new Map([["approved_emergency", [entry]]]);
  const run = guarded(() => {
    emergencyGrants(new Map([["preferences", preferences]]), catalog, call);
    return handled(0, []);
  });
  return run.kind === "defer" ? run.reason : undefined;
}

const grant = (target: YamlValue, condition: YamlValue, ...more: [string, YamlValue][]) =>
  new Map<string, YamlValue>([["target", target], ["when", condition], ...more]);
const plain = when("risk", ["high"]);

void test("a condition Python would refuse or read from the host is left to it", () => {
  assert.equal(refusal(grant("big", plain)), undefined);
  for (const condition of [
    new Map(),
    "always",
    when("risk", []),
    when("risk", "high"),
    when("risk", ["severe"]),
    when("risk", [1]),
    when("min_headroom", [50]),
  ])
    assert.equal(refusal(grant("big", condition)), "a grant condition");
});

void test("a target that is no catalog model or emergency effort of one is left to Python", () => {
  for (const target of [1, "small", "big@low", "small@max"])
    assert.equal(refusal(grant(target, plain)), "a conditional grant target");
  assert.equal(refusal(grant("big", plain, ["tier", "fast"])), "a pending grant");
});

void test("an emergency grant opens what Python's emergency access opens", () => {
  const entries = ["big@max", "big@low", "unknown", { target: "costly", tier: "fast" }, "gm:*", 1];
  const list = entries.map((entry) =>
    typeof entry === "object" ? new Map(Object.entries(entry)) : entry,
  );
  const assets = new Map([["preferences", new Map([["approved_emergency", list]])]]);
  const grants = emergencyGrants(assets, catalog, call);
  const offered = (id: string, cost: string, account: string) => {
    const model = new Map([
      ["id", id],
      ["cost", cost],
    ]);
    const found = grants.access(model, account, (spelled) => spelled.toLowerCase());
    return [found.allowed, [...found.blocked].map(String).toSorted((a, b) => a.localeCompare(b))];
  };
  assert.deepEqual(offered("big", "normal", "codex"), [true, ["ultra"]]);
  assert.deepEqual(offered("costly", "emergency", "codex"), [false, ["max", "ultra"]]);
  assert.deepEqual(offered("costly", "emergency", "GM"), [true, []]);
});
