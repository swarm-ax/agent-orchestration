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

function refusal(entry: Map<string, YamlValue>) {
  const preferences = new Map([["approved_emergency", [entry]]]);
  const run = guarded(() => {
    emergencyGrants(new Map([["preferences", preferences]]), catalog, call);
    return handled(0, []);
  });
  return run;
}

const grant = (target: YamlValue, condition: YamlValue, ...more: [string, YamlValue][]) =>
  new Map<string, YamlValue>([["target", target], ["when", condition], ...more]);
const plain = when("risk", ["high"]);

const invalid = {
  kind: "handled",
  exitCode: 1,
  stdout:
    "error: invalid emergency approval\naction: fix preferences.approved_emergency in assets.yaml and rerun\n",
  stderr: "",
};

void test("invalid conditions are refused while supported empty conditions remain valid", () => {
  assert.deepEqual(refusal(grant("big", plain)), handled(0, []));
  assert.deepEqual(refusal(grant("big", new Map())), handled(0, []));
  for (const condition of [
    "always",
    when("risk", []),
    when("risk", "high"),
    when("risk", ["severe"]),
    when("risk", [1]),
    when("unknown", [50]),
  ])
    assert.deepEqual(refusal(grant("big", condition)), invalid);
  for (const condition of [when("role", ["reviewer"]), when("min_headroom", 50)])
    assert.deepEqual(refusal(grant("big", condition)), {
      kind: "defer",
      reason: "a grant condition",
    });
});

void test("non-text conditional targets are refused; unsupported valid targets defer", () => {
  assert.deepEqual(refusal(grant(1, plain)), invalid);
  for (const target of ["small", "big@low", "small@max", "gm:*"])
    assert.deepEqual(refusal(grant(target, plain)), {
      kind: "defer",
      reason: "a conditional grant target",
    });
  assert.deepEqual(refusal(grant("big", plain, ["tier", "fast"])), {
    kind: "defer",
    reason: "a pending grant",
  });
});

void test("non-list emergency approvals are refused", () => {
  const assets = new Map([["preferences", new Map([["approved_emergency", "bad"]])]]);
  assert.deepEqual(
    guarded(() => {
      emergencyGrants(assets, catalog, call);
      return handled(0, []);
    }),
    invalid,
  );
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
