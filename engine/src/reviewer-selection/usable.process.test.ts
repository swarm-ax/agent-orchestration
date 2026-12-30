import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SelectionRefusal } from "../commands/shared/result.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  type Catalog,
  Defer,
  loadCatalog,
  usableModels,
  standingEmergencyAccess,
} from "./entry.ts";

// Differential parity for `usableModels`: each case runs `_usable_review_models` and the TS port on
// the same catalog, assets, offers, clock and floor. Malformed input must fail with an action.
const root = new URL("../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");

const DRIVER = String.raw`
import json, sys
from datetime import datetime, timedelta, timezone
sys.path.insert(0, sys.argv[1])
import orch
reviewer = orch._sibling_module("orch_dispatch_reviewer")
assets_mod = orch._sibling_module("orch_assets")
def enc(v):
    if isinstance(v, dict): return ["$map", [[k, enc(x)] for k, x in v.items()]]
    if isinstance(v, (list, tuple)): return [enc(x) for x in v]
    return v
job = json.load(sys.stdin)
cases = job["cases"]
catalog = orch.load_catalog_with_local(job["catalog"], job["assets"])
def run(case):
    now = datetime.fromtimestamp(case["now"] / 1000, timezone(timedelta(minutes=case["offset"])))
    view = assets_mod.effective_asset_view(case["assets"], None)
    return enc(reviewer._usable_review_models(orch, catalog, view, case["available"], now, floor=case["floor"]))
out = []
for case in cases:
    try: out.append({"ok": run(case)})
    except Exception as error: out.append({"error": type(error).__name__})
json.dump(out, sys.stdout)
`;

type Outcome = { ok: unknown } | { error: string };
type Case = Record<string, unknown>;

function python(cases: Case[], catalog: string, assets: string): Outcome[] {
  const run = spawnSync("python3", ["-I", "-c", DRIVER, scripts], {
    input: JSON.stringify({ cases, catalog, assets }),
    env: { ...process.env, AO_ENGINE: "python" },
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as Outcome[];
}

function enc(value: unknown): unknown {
  if (value instanceof Map)
    return ["$map", [...(value as Map<string, unknown>)].map(([key, item]) => [key, enc(item)])];
  if (Array.isArray(value)) return (value as unknown[]).map(enc);
  return value ?? null;
}

function toMap(value: unknown): YamlValue {
  if (Array.isArray(value)) return value.map(toMap);
  if (value !== null && typeof value === "object")
    return new Map(Object.entries(value).map(([key, item]) => [key, toMap(item)]));
  return value as YamlValue;
}

function compare(
  name: string,
  cases: Case[],
  expected: Outcome[],
  run: (item: Case) => unknown,
): void {
  assert.equal(expected.length, cases.length, name);
  for (const [at, item] of cases.entries()) {
    const want = expected[at] as Outcome;
    let got: { ok: unknown } | { refusal: string };
    try {
      got = { ok: enc(run(item)) };
    } catch (error) {
      if (!(error instanceof SelectionRefusal)) throw error;
      assert.deepEqual(error.result, {
        status: "handled",
        exitCode: 1,
        stdout: "",
        stderr: `error: ${error.message}\n`,
      });
      assert.equal(error.message.split("\naction: ").length, 2);
      got = { refusal: error.message };
    }
    const label = `${name} ${JSON.stringify(item)}`;
    if ("error" in want)
      assert.ok(
        "refusal" in got,
        `${label}: Python raised ${want.error}, TS gave ${JSON.stringify(got)}`,
      );
    else assert.deepEqual(got, { ok: want.ok }, label);
  }
}

const scratch = mkdtempSync(join(tmpdir(), "reviewer-quota-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

function catalogAt(name: string, text: string): { path: string; assets: string; catalog: Catalog } {
  const dir = join(scratch, name);
  mkdirSync(dir);
  const path = join(dir, "catalog.yaml");
  writeFileSync(path, text);
  const assets = join(dir, "assets.yaml");
  return { path, assets, catalog: loadCatalog(path, assets) };
}

const models = `models:
  - id: strong-1
    aliases: [strong]
    scores: {low: 30, medium: 45, high: 52, max: 70}
  - id: weak-2
    scores: {low: 10, high: 15}
  - id: emerg-3
    cost: emergency
    scores: {low: 60, high: 70}
  - id: coord-4
    coordinator: true
    scores: {high: 60}
  - id: unrated-5
    rating: unrated
    scores: {high: 60}
  - id: text-6
    scores: {low: "٥٨", high: 58}
  - id: knee-7
    scores: {low: 40, medium: 41, high: 50}
  - id: none-8
  - id: lab/routed-9
    aliases: [routed-9]
    scores: {medium: 55}
  - id: dup-10
    aliases: [shared]
    scores: {high: 55}
  - id: dup-11
    aliases: [shared]
    scores: {high: 55}
  - id: odd-12
    scores: {turbo: 60, high: 55, xhigh: 58}
  - id: top-13
    scores: {high: 80, max: 90}
  - id: tie-14
    scores: {low: 50, medium: 50, high: 50}
  - id: neg-15
    scores: {high: -1}
  - id: xh-16
    scores: {high: 48, xhigh: 58}
`;
// A second catalog changes which efforts count as emergency ones.
const catalogs = [
  ["default", models],
  ["emergency", `emergency_efforts: [xhigh, ultra]\n${models}`],
  ["no-emergency", `emergency_efforts: []\n${models}`],
] as const;

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const at = (minutes: number): string => new Date(NOW + minutes * 60000).toISOString();

const lab = (extra: Case): Case => ({ providers: [{ id: "lab", ...extra }] });
const group = (extra: Case, name = "g1", listed: string[] = ["strong-1", "weak-2"]): Case =>
  lab({ groups: [{ name, models: listed, ...extra }] });

const layouts: Case[] = [
  {},
  { providers: [] },
  lab({}),
  { providers: [{ id: "lab" }, { id: "other", status: "exhausted", exhausted_until: at(90) }] },
  lab({ status: "exhausted", exhausted_until: at(90) }),
  lab({ status: "exhausted", exhausted_until: at(-90) }),
  lab({ status: "exhausted", resets_at: at(-5) }),
  lab({ status: "exhausted" }),
  lab({ status: "low" }),
  lab({ pay_per_use: true }),
  lab({ policy: "avoid" }),
  lab({ policy: "preserve" }),
  lab({ policy: 7 }),
  group({ status: "exhausted", resets_at: at(60) }),
  group({ status: "exhausted", resets_at: at(-60) }),
  group({ status: "low" }),
  group({ policy: "avoid" }),
  group({ unprobed: true, policy: "avoid" }),
  group({}, "weak-2", []),
  lab({ groups: [{ name: "locks", exhausted_models: { "strong-1": at(60) } }] }),
  lab({ groups: [{ name: "g", models: ["strong"], exhausted_models: { strong: at(60) } }] }),
  lab({ groups: [{ name: "g", models: ["strong"], exhausted_models: { strong: at(-60) } }] }),
  lab({ groups: ["unreadable"] }),
  lab({ groups: [{ name: "g", models: [5] }] }),
  lab({ efforts: ["low"] }),
  lab({ efforts: ["HIGH", "Medium"] }),
  lab({ efforts: [] }),
  lab({ efforts: "high" }),
  lab({ efforts: ["high", 5] }),
  lab({ efforts: ["turbo"] }),
  lab({ efforts: ["high", "turbo"] }),
  lab({ efforts: null }),
  lab({ model_efforts: { strong: ["high"] } }),
  lab({ model_efforts: { "strong-1": ["low"] }, efforts: ["high"] }),
  lab({ model_efforts: { "weak-2": ["low"] }, efforts: ["high"] }),
  lab({ model_efforts: "x", efforts: ["high"] }),
  lab({ model_efforts: {}, efforts: ["low"] }),
  lab({ model_efforts: { shared: ["high"] } }),
  lab({ service_tier: "fast" }),
  lab({ service_tier: "fast-when-approved" }),
  lab({ service_tier: "default" }),
  lab({ windows: [{ window: "5h", used_percent: 60, resets_at: at(240), observed_at: at(-60) }] }),
  { providers: [{ id: "lab" }, { id: "LAB" }] },
  { providers: [{ id: "lab", aliases: ["x"] }] },
  { providers: 5 },
];

const preferences: Case[] = [
  {},
  { below_tier: "proceed" },
  { below_tier: "stage" },
  { models: { avoid: ["weak-2", "unknown-9", "acme:strong-1"] } },
  { models: { avoid: ["strong"] }, below_tier: "proceed" },
  { approved_emergency: ["emerg-3"] },
  {
    approved_fast: [],
    approved_emergency: [
      "strong-1@max",
      { target: "emerg-3", when: { risk: ["high"] } },
      { target: "emerg-3", until: at(60) },
      { target: "lab:*", until: at(-60) },
    ],
  },
  { approved_emergency: [] },
  { tier_floors: { T1: 0 } },
  { tier_floors: "none" },
  { tier_floors: { T3: "50" } },
  { tier_floors: { T3: true } },
];

const offerLists: (string[] | null)[] = [
  null,
  [],
  ["lab:strong-1"],
  ["lab:strong", "lab:weak-2"],
  ["lab:acme/strong-1", "other:strong"],
  ["lab:routed-9", "other:routed-9", "lab:lab/routed-9"],
  ["lab:emerg-3", "lab:coord-4", "lab:unrated-5", "lab:text-6", "lab:knee-7", "lab:none-8"],
  ["lab:shared", "lab:dup-10"],
  ["lab:odd-12", "lab:top-13", "lab:tie-14", "lab:neg-15", "lab:xh-16"],
  ["lab: strong-1 ", "LAB:strong-1", "lab:unknown", "strong-1", ":strong-1", "lab:"],
  ["other:weak-2", "lab:weak-2", "lab:weak-2"],
  ["lab:strong-1", "lab:knee-7", "lab:tie-14", "lab:top-13", "lab:weak-2"],
];
const floors = [0, 20, 45, 50, 57, 100];

function buildCases(): Case[] {
  const cases: Case[] = [];
  let count = 0;
  for (const layout of layouts)
    for (const prefs of preferences)
      for (const available of offerLists)
        for (const floor of floors) {
          const assets =
            Object.keys(prefs).length === 0 ? layout : { ...layout, preferences: prefs };
          cases.push({ assets, available, floor, now: NOW, offset: 0 });
          if (count++ % 7 === 0) cases.push({ assets, available, floor, now: NOW, offset: 120 });
        }
  return cases;
}

void test("usableModels matches Python", () => {
  for (const [name, text] of catalogs) {
    const { path, assets, catalog } = catalogAt(name, text);
    const cases = buildCases().filter((_, index) => name === "default" || index % 3 === 0);
    const expected = python(cases, path, assets);
    const sizes = expected.map((out) =>
      "ok" in out && Array.isArray(out.ok) ? out.ok.length : -1,
    );
    // The corpus must exercise both outcomes: offers kept and offers dropped.
    assert.ok(sizes.filter((size) => size > 0).length > 600, name);
    assert.ok(sizes.filter((size) => size === 0).length > 600, name);
    compare(
      `usable ${name}`,
      cases,
      expected,
      (item) =>
        usableModels(
          catalog,
          toMap(item.assets) as YamlMap,
          (item.available as string[] | null) ?? undefined,
          { ms: item.now as number, offsetMinutes: item.offset as number },
          item.floor as number,
        ) ?? null,
    );
  }
});

void test("fast-when-approved does not filter reviewer offers", () => {
  const { path, assets, catalog } = catalogAt("fast-tier", models);
  const map = {
    ...lab({ service_tier: "fast-when-approved" }),
    preferences: { approved_fast: [] },
  };
  const available = ["lab:strong-1"];
  const case_ = { assets: map, available, floor: 50, now: NOW, offset: 0 };
  const expected = python([case_], path, assets);
  const first = expected[0];
  assert.ok(first && "ok" in first && Array.isArray(first.ok) && first.ok.length === 1);
  compare("fast-when-approved", [case_], expected, () =>
    usableModels(catalog, toMap(map) as YamlMap, available, { ms: NOW, offsetMinutes: 0 }, 50),
  );
});

for (const [name, grant, approved, deferred] of [
  ["headroom", { target: "emerg-3", when: { min_headroom: 25 } }, true, true],
  ["compact expiry", { target: "emerg-3", until: "20261227T000000-0500" }, true, false],
  ["hour offset", { target: "emerg-3", until: "2026-12-27T00-05" }, true, false],
  ["week expiry", { target: "emerg-3", until: "2026-W52-7T00:00:00Z" }, true, false],
  ["invalid expiry", { target: "emerg-3", until: "2026-12-27T25:00:00Z" }, false, false],
  ["malformed offset", { target: "emerg-3", until: "2099-12-22T10:00:00+bad" }, false, false],
  ["naive expiry", { target: "emerg-3", until: "2026-12-27T00:00:00" }, false, false],
  ["space-prefixed expiry", { target: "emerg-3", until: " 2026-12-27T00:00:00Z" }, false, false],
  [
    "expired headroom",
    { target: "emerg-3", until: at(-60), when: { min_headroom: 25 } },
    false,
    false,
  ],
] as const) {
  void test(`emergency approval with ${name} follows Python's offer decision or defers`, () => {
    const { path, assets, catalog } = catalogAt(name, models);
    const map = { ...lab({ used_percent: 40 }), preferences: { approved_emergency: [grant] } };
    const available = ["lab:emerg-3"];
    const item = { assets: map, available, floor: 50, now: NOW, offset: 0 };
    const oracle = python([item], path, assets);
    const first = oracle[0];
    assert.ok(first && "ok" in first && Array.isArray(first.ok));
    assert.equal(first.ok.length, approved ? 1 : 0);
    const run = () =>
      usableModels(catalog, toMap(map) as YamlMap, available, { ms: NOW, offsetMinutes: 0 }, 50);
    if (deferred) assert.throws(run, Defer);
    else compare(name, [item], oracle, run);
  });
}

void test("the native eligibility path preserves reset binding and refuses invalid score and floor fields", () => {
  const { catalog } = catalogAt(
    "invalid-eligibility",
    `${models}
  - id: bad-scores
    scores: [1, 2]
`,
  );
  const now = { ms: NOW, offsetMinutes: 0 };
  const binding = toMap({
    preferences: { approved_emergency: [{ target: "emerg-3", until: "next-reset", bound: [] }] },
  }) as YamlMap;
  assert.throws(
    () => standingEmergencyAccess(binding, catalog, now),
    (error) => error instanceof Defer && error.message.includes("reset-bound emergency approval"),
  );
  assert.throws(
    () => usableModels(catalog, new Map(), ["lab:bad-scores"], now),
    pythonRegex(String.raw`scores is not a mapping\naction:.*catalog`),
  );
  const badFloor = toMap({ preferences: { tier_floors: { T3: "50" } } }) as YamlMap;
  assert.equal(usableModels(catalog, badFloor, ["lab:strong-1"], now)?.length, 1);
  badFloor.set(
    "providers",
    toMap([
      {
        id: "lab",
        windows: [{ window: "5h", used_percent: 60, resets_at: at(240), observed_at: at(-60) }],
      },
    ]),
  );
  assert.throws(
    () => usableModels(catalog, badFloor, ["lab:strong-1"], now),
    pythonRegex(String.raw`T3 tier floor is not a number\naction:.*tier_floors.T3`),
  );
});
