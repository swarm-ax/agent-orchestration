// The grant shapes Python drops or reads another way, which the assets check of a sandboxed host
// need not let through: none of them may authorize a call.
import assert from "node:assert/strict";
import test from "node:test";

import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { resolver } from "../reviewer-selection/entry.ts";
import { authorProvider, emergencyGrants } from "./reviewer-grants.ts";

const model = (id: string, cost: string, ...more: [string, YamlValue][]): YamlMap =>
  new Map<string, YamlValue>([["id", id], ["cost", cost], ...more]);
const big = model("big", "normal", ["aliases", ["vast"]]);
const costly = model("costly", "emergency");
const catalog = new Map([["models", [big, costly]]]);
const call = {
  complexity: "standard",
  risk: "low",
  role: "reviewer",
  now: { ms: Date.parse("2026-11-20T21:00:00Z"), offsetMinutes: 0 },
  poolId: (spelled: string) => spelled.toLowerCase(),
};
const map = (given: object): YamlMap => new Map(Object.entries(given) as [string, YamlValue][]);

function read(entries: readonly YamlValue[], readings: readonly YamlValue[] = []) {
  const windows = readings.map((used, at) => map({ window: `${at + 1}h`, used_percent: used }));
  return emergencyGrants(
    new Map<string, YamlValue>([
      ["providers", [map({ id: "gm", windows })]],
      ["preferences", new Map([["approved_emergency", [...entries]]])],
    ]),
    catalog,
    call,
  );
}

/** Whether the grant lets the emergency model in, and the notes it prints. */
function asked(grant: object, readings?: readonly YamlValue[]): [boolean, string[]] {
  const grants = read([map({ target: "costly", ...grant })], readings);
  return [grants.access(costly, "gm").allowed, grants.skipped(costly, "gm")];
}

void test("a condition Python refuses never authorizes and prints no note", () => {
  for (const when of [
    "always",
    null,
    [],
    map({ risk: [] }),
    map({ risk: "low" }),
    map({ risk: ["severe"] }),
    map({ risk: ["low", 1] }),
    map({ role: ["worker"] }),
    map({ weekday: ["monday"] }),
    map({ toString: ["low"] }),
    map({ risk: ["low"], weekday: ["monday"] }),
    map({ min_headroom: [50] }),
    map({ min_headroom: true }),
    map({ min_headroom: 101 }),
    map({ min_headroom: -1 }),
  ])
    assert.deepEqual(asked({ when }, [0]), [false, []]);
  assert.deepEqual(asked({ when: map({ risk: ["low"] }), tier: "fast" }), [false, []]);
  for (const target of [1, "small", "costly@low", "small@max"])
    assert.deepEqual(asked({ target, when: map({ risk: ["low"] }) }), [false, []]);
});

void test("a condition that fails names the first field, and headroom the offer's own pool", () => {
  const skipped = (why: string) => [false, [`note: grant for costly skipped: ${why}`]];
  assert.deepEqual(asked({ when: new Map() }), [true, []]);
  assert.deepEqual(asked({ when: map({ role: ["reviewer"], min_headroom: 40 }) }, [60, 10]), [
    true,
    [],
  ]);
  assert.deepEqual(
    asked({ when: map({ role: ["implementer"], risk: ["medium", "high"] }) }),
    skipped("risk low not in [medium, high]"),
  );
  assert.deepEqual(
    asked({ when: map({ role: ["implementer", "orchestrator"] }) }),
    skipped("role reviewer not in [implementer, orchestrator]"),
  );
  assert.deepEqual(
    asked({ when: map({ min_headroom: 40.5 }) }, [60, 10]),
    skipped("min_headroom 40% below 40.5%"),
  );
  for (const readings of [[], [10, null]])
    assert.deepEqual(
      asked({ when: map({ min_headroom: 5 }) }, readings),
      skipped("min_headroom 5% requires known quota usage"),
    );
});

void test("an approval out of its time never authorizes", () => {
  const live = "2026-11-20T21:00:01+00:00";
  assert.equal(asked({ until: live })[0], true);
  for (const until of [
    "2026-11-20T21:00:00+00:00",
    "2026-11-21",
    "2026-11-21T00:00:00",
    "soon",
    // Hour 24: Python 3.12 drops the approval.
    "2026-11-21T24:00:00+00:00",
    "20261121T240000Z",
    "2026-W48-1T24:00:00+00:00",
    "reset",
    "next-reset",
    20261121,
    null,
  ])
    assert.deepEqual(asked({ until, when: map({ risk: ["high"] }) }), [false, []]);
  const bound = [map({ scope: "('gm', None, 3600)", used_percent: 5 })];
  const pool = { target: "gm:*", until: "next-reset" };
  assert.equal(asked({ ...pool, bound }, [5])[0], true);
  assert.equal(asked({ ...pool, bound, backstop: live }, [5])[0], true);
  assert.equal(asked({ ...pool, bound, backstop: "2026-11-20T21:00:00Z" }, [5])[0], false);
  assert.equal(
    asked({ ...pool, bound: [map({ scope: "('x', None, 3600)", used_percent: 5 })] }, [5])[0],
    false,
  );
});

void test("an emergency grant opens what Python's emergency access opens", () => {
  const entries = ["big@max", "big@low", "unknown", map({ target: "costly", tier: "fast" }), 1];
  const grants = read([...entries, map({ target: "GM:*", when: map({ risk: ["low"] }) })]);
  const offered = (found: YamlMap, account: string) => {
    const { allowed, blocked } = grants.access(found, account);
    return [allowed, [...blocked].map(String).toSorted((a, b) => a.localeCompare(b))];
  };
  assert.deepEqual(offered(big, "codex"), [true, ["ultra"]]);
  assert.deepEqual(offered(costly, "codex"), [false, ["max", "ultra"]]);
  assert.deepEqual(offered(costly, "gm"), [true, []]);
  assert.deepEqual(offered(costly, ""), [false, ["max", "ultra"]]);
});

void test("the author's provider is the one that offers the model as spelled", () => {
  const resolve = resolver(catalog);
  const found = (spelled: string, ...pairs: string[]) =>
    authorProvider(big, spelled, pairs, resolve);
  assert.equal(found("a:big @ high", "a:big", "b:big"), "a");
  assert.equal(found("b/big", "a:big", "b:big"), "b");
  assert.equal(found("big", "a:big", "b:big"), "");
  assert.equal(found("vast", "a:big", "b:vast"), "b");
  assert.equal(found("big", "a:vast"), "a");
  assert.equal(found("c:big", "a:big"), "c");
  assert.equal(found("big"), "");
});
