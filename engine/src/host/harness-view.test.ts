import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { isWholeDecimal, parseAssets, preference } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { assetView } from "./assets.ts";
import { aliasCollisions, effectiveAssets, sharedProbeNotes } from "./harness-view.ts";

function assets(value: unknown, text = JSON.stringify(value)): YamlMap {
  const loaded = parseAssets(text, "<assets>", undefined, true);
  assert.ok(loaded.ok);
  return loaded.assets;
}

const BASE = {
  preferences: { models: { avoid: ["x"] }, quota: { pacing: "on" }, approved_fast: [] },
  providers: [
    { id: "alpha", aliases: { t3: "route-a" }, service_tier: "default" },
    { id: "beta", aliases: { codex: ["route-a"] } },
  ],
};

void test("an overlay merges preferences, routines and pool fields, keeping shared settings", () => {
  const view = effectiveAssets(
    assets({
      ...BASE,
      harnesses: {
        t3: {
          providers: { alpha: { service_tier: "fast", effort_key: "effort" }, unknown: {} },
          preferences: {
            quota: { high_risk_reserve_percent: 5 },
            models: {},
            approved_fast: ["alpha"],
            retro: null,
            review: { cross_family_high_risk: "strict" },
          },
          routines: { tick: { interval_minutes: 5 } },
          adapters: { snapshot: "t3", dispatch: "bogus" },
        },
      },
    }),
    "t3",
  );
  assert.equal(preference(view.assets, "quota.pacing"), "on");
  assert.equal(preference(view.assets, "quota.high_risk_reserve_percent"), 5);
  assert.equal(preference(view.assets, "tick.interval_minutes"), 5);
  assert.deepEqual(preference(view.assets, "approved_fast"), []);
  assert.deepEqual(preference(view.assets, "models.avoid"), ["x"]);
  const alpha = (view.assets.get("providers") as (YamlMap | undefined)[])[0];
  assert.equal(alpha?.get("service_tier"), "fast");
  assert.equal(alpha.get("effort_key"), "effort");
  assert.deepEqual([...(view.providerIds ?? [])], ["alpha"]);
  assert.deepEqual([...view.adapters], [["snapshot", "t3"]]);
  assert.equal(view.reviewRequirement, "strict");
});

void test("a whole decimal interval is dropped, as Python drops a float", () => {
  const text = "harnesses: {t3: {routines: {tick: {interval_minutes: 30.0}}}}\n";
  const view = effectiveAssets(assets(undefined, text), "t3");
  assert.equal(preference(view.assets, "tick.interval_minutes"), undefined);
});

void test("aliases resolve by harness and offers keep the dispatch spelling", () => {
  const offered = ["route-a:m", "other:m", "bad"];
  const scoped = effectiveAssets(assets(BASE), "codex");
  assert.equal(scoped.canonicalProvider("Route-A"), "beta");
  assert.deepEqual(scoped.offers(offered), offered);
  assert.throws(() => effectiveAssets(assets(BASE), undefined).canonicalProvider("route-a"), {
    message: "ambiguous provider alias",
  });
});

void test("an overlay's allowlist filters offers; a malformed overlay offers no pool", () => {
  const listed = effectiveAssets(
    assets({ ...BASE, harnesses: { t3: { providers: { beta: {} } } } }),
    "t3",
  );
  assert.deepEqual(listed.offers(["route-a:m", "beta:m"]), ["beta:m"]);
  const malformed = effectiveAssets(assets({ ...BASE, harnesses: { t3: 3 } }), "t3");
  assert.deepEqual(malformed.offers(["beta:m", "bad"]), ["bad"]);
  const other = effectiveAssets(assets({ ...BASE, harnesses: { t3: 3 } }), "codex");
  assert.equal(other.providerIds, undefined);
});

void test("collisions name repeated pool IDs and aliases that reach two pools", () => {
  const raw = assets({
    providers: [
      { id: "alpha", aliases: ["shared", "beta"] },
      { id: "beta", aliases: { t3: "shared" } },
      { id: "Alpha" },
    ],
  });
  assert.deepEqual(aliasCollisions(raw), [
    "assets providers: duplicate canonical provider ID 'Alpha'",
    "assets global provider aliases: 'beta' points to more than one shared pool",
    "assets provider aliases for t3: 'shared' points to more than one shared pool",
  ]);
});

void test("collisions quote unusual provider IDs on one line", () => {
  for (const [id, expected] of [
    ["café", '"café"'],
    ["a'b", '"a\'b"'],
    ["line\nbreak", '"line\\nbreak"'],
    ["a\u2028b", '"a\\u2028b"'],
    ["a\u2029b", '"a\\u2029b"'],
    ["a\u0085b", '"a\\u0085b"'],
    ["a\u007fb", '"a\\u007fb"'],
    ["a\u009bb", '"a\\u009bb"'],
  ] as const) {
    const raw: YamlMap = new Map([["providers", [new Map([["id", id]]), new Map([["id", id]])]]]);
    assert.deepEqual(aliasCollisions(raw), [
      `assets providers: duplicate canonical provider ID ${expected}`,
    ]);
  }
});

void test("pools that probe one account are noted, through a link too", (t) => {
  const root = mkdtempSync(join(tmpdir(), "harness-view-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".claude"));
  symlinkSync(join(root, ".claude"), join(root, "linked"));
  const raw = assets({
    providers: [
      { id: "claude" },
      { id: "second", probe: { kind: "claude", config_dir: "~/linked" } },
      { id: "third", probe: { kind: "claude", config_dir: "~/other" } },
      { id: "fourth", probe: { kind: "custom", n: 1 } },
      { id: "fifth", probe: { kind: "custom", n: 1 } },
      { id: "off", policy: "avoid", probe: { kind: "claude" } },
    ],
  });
  assert.deepEqual(sharedProbeNotes(raw, { cwd: root, env: { HOME: root } }), [
    "assets providers claude and second share a probe account; use aliases for one pool",
    "assets providers fourth and fifth share a probe account; use aliases for one pool",
  ]);
});

void test("an opened view keeps the aliases it was opened with", () => {
  const raw = assets({ providers: [{ id: "alpha", aliases: ["first"] }] });
  const view = assetView({ cwd: "/", assetsPath: "<assets>", env: {} }, raw);
  const harness = effectiveAssets(raw, undefined);
  const [pool] = raw.get("providers") as [YamlMap];
  (pool.get("aliases") as string[]).push("later");
  for (const each of [view, harness]) {
    assert.equal(each.canonicalProvider("first"), "alpha");
    assert.equal(each.canonicalProvider("later"), "later");
  }
});

void test("a custom probe compares as Python compares it", () => {
  const raw = assets({
    providers: [
      { id: "a", probe: { kind: "custom", option: true, nested: [{ n: 0 }] } },
      { id: "b", probe: { kind: "custom", option: 1, nested: [{ n: false }] } },
      { id: "c", probe: { kind: "custom", option: "1", nested: [{ n: 0 }] } },
    ],
  });
  assert.deepEqual(sharedProbeNotes(raw, { cwd: "/", env: {} }), [
    "assets providers a and b share a probe account; use aliases for one pool",
  ]);
});

void test("editing the view's nested settings leaves the input untouched", () => {
  const raw = assets({ preferences: { tick: { interval_minutes: 7 } } });
  const view = effectiveAssets(raw, "t3");
  const tick = preference(view.assets, "tick") as YamlMap;
  tick.set("interval_minutes", 9);
  assert.equal(preference(raw, "tick.interval_minutes"), 7);
});

void test("an overlay keeps which numbers were written as decimals", () => {
  const text = `top: 30.0
providers: [{id: alpha}, 5.0]
harnesses: {t3: {providers: {alpha: {service_tier: fast}}, preferences: {own: 2.0}}}
`;
  const view = effectiveAssets(assets(undefined, text), "t3");
  assert.equal(isWholeDecimal(view.assets, "top"), true);
  assert.equal(isWholeDecimal(view.assets.get("providers") as YamlValue[], "1"), true);
  assert.equal(isWholeDecimal(view.assets.get("preferences") as YamlMap, "own"), true);
});

void test("a preferences map replacing a decimal scalar drops its mark", () => {
  const text = "preferences: 7.0\nharnesses: {t3: {preferences: {own: 2.0}}}\n";
  const view = effectiveAssets(assets(undefined, text), "t3");
  assert.equal(isWholeDecimal(view.assets, "preferences"), false);
  assert.equal(isWholeDecimal(view.assets.get("preferences") as YamlMap, "own"), true);
});
