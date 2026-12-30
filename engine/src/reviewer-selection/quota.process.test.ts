import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  avoidMatch,
  type Catalog,
  type CatalogModel,
  Defer,
  effortsEntry,
  loadCatalog,
  modelGroup,
  modelLock,
  modelPolicy,
  type Now,
  parseTime,
  providerState,
  scopeState,
} from "./entry.ts";
import { resolver } from "./resolve.ts";

// Differential parity for the quota state and the model policy helpers: each case runs the Python
// function and the TS port on the same input. Malformed input must fail with an action.
const root = new URL("../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");

const DRIVER = String.raw`
import json, sys
from datetime import datetime, timedelta, timezone
sys.path.insert(0, sys.argv[1])
import orch
assets_mod = orch._sibling_module("orch_assets")
def enc(v):
    if isinstance(v, dict): return ["$map", [[k, enc(x)] for k, x in v.items()]]
    if isinstance(v, (list, tuple)): return [enc(x) for x in v]
    return v
job = json.load(sys.stdin)
op, cases = job["op"], job["cases"]
catalog = orch.load_catalog_with_local(job["catalog"], job["assets"])
def view(raw): return assets_mod.effective_asset_view(raw, None)
def clock(case):
    return datetime.fromtimestamp(case["now"] / 1000, timezone(timedelta(minutes=case["offset"])))
def ms(dt): return None if dt is None else round(dt.timestamp() * 1000, 3)
def model_of(case):
    return next((m for m in catalog["models"] if m["id"] == case.get("model")), None)
def run(case):
    now = clock(case) if "now" in case else None
    if op == "parse": return ms(orch.parse_time(case["value"], now))
    if op == "scope":
        st, expired = orch.group_state(case["scope"], now)
        return [st if isinstance(st, str) else "", expired]
    if op == "provider":
        pool, st, expired = orch.provider_state(view(case["assets"]), case["provider"], now)
        return [enc(pool), st if isinstance(st, str) else "", expired]
    if op == "lock":
        lock = orch.model_lock(case.get("group"), case["mid"], model_of(case), now)
        return None if lock is None else [ms(lock[0]), lock[1]]
    resolve = orch._catalog_model_resolver(catalog)
    if op == "group": return enc(orch.model_group(case.get("pool"), case["mid"], model_of(case)))
    if op == "policy":
        avoid = assets_mod.model_avoid_match(case.get("assets") or {}, resolve)
        return orch.model_policy(case.get("pool"), case.get("mid"), model_of(case), case.get("group"), avoid=avoid)
    if op == "efforts":
        key, offered = assets_mod.model_efforts_entry(case["pool"], case["mid"], model_of(case), resolve)
        return None if key is None else [key, enc(offered)]
out = []
for case in cases:
    try: out.append({"ok": run(case)})
    except Exception as error: out.append({"error": type(error).__name__})
json.dump(out, sys.stdout)
`;

type Outcome = { ok: unknown } | { error: string };
type Case = Record<string, unknown>;

function python(op: string, cases: Case[], catalog: string, assets: string): Outcome[] {
  const run = spawnSync("python3", ["-I", "-c", DRIVER, scripts], {
    input: JSON.stringify({ op, cases, catalog, assets }),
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
  allowsRefusal: (item: Case) => boolean = () => false,
): void {
  assert.equal(expected.length, cases.length, name);
  for (const [at, item] of cases.entries()) {
    const want = expected[at] as Outcome;
    let got: { ok: unknown } | { refusal: string };
    try {
      got = { ok: enc(run(item)) };
    } catch (error) {
      if (error instanceof Defer && allowsRefusal(item)) continue;
      if (!(error instanceof Error) || !error.message.includes("\naction:")) throw error;
      got = { refusal: error.message };
    }
    const label = `${name} ${JSON.stringify(item)}`;
    if ("error" in want)
      assert.ok(
        "refusal" in got,
        `${label}: Python raised ${want.error}, TS gave ${JSON.stringify(got)}`,
      );
    else if ("refusal" in got && allowsRefusal(item)) continue;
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
  - id: weak-2
  - id: lab/routed-12
    aliases: [routed-12]
  - id: dup-13
    aliases: [shared]
  - id: dup-14
    aliases: [shared]
  - id: named-15
    name: Fancy Name
    aliases: [fancy]
  - id: nonesuch-16
    aliases: [none]
`;

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const OFFSETS = [0, 120, -330];
const clockOf = (item: Case): Now => ({
  ms: item.now as number,
  offsetMinutes: item.offset as number,
});
const at = (minutes: number): string => new Date(NOW + minutes * 60000).toISOString();

function withClocks(items: Case[]): Case[] {
  return OFFSETS.flatMap((offset) => items.map((item) => ({ ...item, now: NOW, offset })));
}

void test("parse_time matches Python", () => {
  const { path, assets } = catalogAt("parse", models);
  const values: unknown[] = [
    null,
    "",
    "  ",
    "2026-12-22T10:00:00Z",
    "2026-12-22T10:00:00+02:00",
    "2026-12-22T10:00:00-05:30",
    "2026-12-22 10:00:00",
    "2026-12-22T10:00",
    "2026-12-22T10:00Z",
    "2026-12-22T10:00:00.5Z",
    "2026-12-22T10:00:00.123Z",
    "  2026-12-22T10:00:00Z  ",
    "2026-12-22",
    "2028-02-29",
    "2027-02-29",
    "2026-02-30",
    "2026-13-01",
    "0000-01-01",
    "2026-12-22T12:00:00Z",
    "2026-12-22T11:59:59Z",
    "tomorrow",
    "soon",
    "never",
    "2026-12-22T10:00:00.1234Z",
    "2026-12-22T25:00:00Z",
    "2026-12-22T10:61:00Z",
    "2026-12-22T11:59:60Z",
    "2026-12-22T10:00:00+0200",
    "2026-12-22T10:00:00+25:00",
    "2099-12-22T10:00:00z",
    "2099-12-22 noon",
    "2099-12-22T10:00:00UTC",
    "2099-12-22T10:00:00+bad",
    "2026-12-22T10:20:30.1x+05",
    "20261222",
    "2026-12-22Z",
    "in 5 days",
    "2026-12-22t10:00",
    "2026-12-22T10",
    "2026-12-22😀10:00:00Z",
    "2026-W52-2T10:00+02",
    "2026W522",
    "2026W522222",
    "2026-12-22T10203012+05:30",
    "2026-W52",
    "2026-12-22T10:00:00,123456+02:00:05",
    "٢٠٢٦-١٢-٢٢",
    5,
    true,
    ["2026-12-22"],
  ];
  const cases = withClocks(values.map((value) => ({ value })));
  const text = cases.filter((item) => item.value === null || typeof item.value === "string");
  compare("parse", text, python("parse", text, path, assets), (item) => {
    const value = parseTime(toMap(item.value), clockOf(item));
    return value === undefined ? undefined : Number(value.toFixed(3));
  });
  for (const item of cases.filter((candidate) => !text.includes(candidate)))
    assert.throws(() => parseTime(toMap(item.value), clockOf(item)), pythonRegex("action:.*ISO"));
});

/** Every combination of two sampled windows with a scope-level lock and reset (the order matters). */
function scopeGrid(): Case[] {
  const instants: (string | null | undefined)[] = [undefined, at(-30), at(0), at(90)];
  const locks: (string | null | undefined)[] = [...instants, "soon", null, ""];
  const windows: Case[] = [];
  for (const status of ["exhausted", "low", "ok"])
    for (const reset of instants)
      windows.push(reset === undefined ? { status } : { status, resets_at: reset });
  const lists: Case[][] = [[], ...windows.map((one) => [one])];
  for (const first of windows) for (const second of windows) lists.push([first, second]);
  const grid: Case[] = [];
  for (const list of lists)
    for (const lock of locks)
      for (const reset of instants.slice(0, 3)) {
        const scope: Case = { status: "exhausted" };
        if (list.length > 0) scope.windows = list;
        if (lock !== undefined) scope.exhausted_until = lock;
        if (reset !== undefined) scope.resets_at = reset;
        grid.push(scope);
      }
  return grid;
}

const scopes = (): Case[] => {
  const past = at(-30);
  const future = at(90);
  const exhausted = (extra: Case): Case => ({ status: "exhausted", ...extra });
  return [
    {},
    { status: "ok" },
    { status: "low" },
    { status: 5 },
    { status: null },
    exhausted({}),
    exhausted({ exhausted_until: past }),
    exhausted({ exhausted_until: at(0) }),
    exhausted({ resets_at: at(0) }),
    exhausted({ windows: [{ status: "exhausted", resets_at: at(0) }] }),
    exhausted({
      windows: [
        { status: "exhausted", resets_at: past },
        { status: "exhausted", resets_at: future },
      ],
    }),
    exhausted({
      windows: [
        { status: "exhausted", resets_at: future },
        { status: "exhausted", resets_at: past },
      ],
    }),
    exhausted({
      windows: [
        { status: "exhausted", resets_at: past },
        { status: "low", resets_at: at(0) },
      ],
    }),
    exhausted({ exhausted_until: future }),
    exhausted({ resets_at: past }),
    exhausted({ resets_at: future }),
    exhausted({ resets_at: "soon" }),
    exhausted({ exhausted_until: "", resets_at: past }),
    exhausted({ exhausted_until: past, resets_at: future }),
    exhausted({ windows: [{ status: "exhausted", resets_at: past }] }),
    exhausted({ windows: [{ status: "exhausted", resets_at: future }] }),
    exhausted({ windows: [{ status: "exhausted", resets_at: past }], resets_at: future }),
    exhausted({ windows: [{ status: "exhausted", resets_at: past }], exhausted_until: future }),
    exhausted({ windows: [{ status: "exhausted" }, { status: "exhausted", resets_at: past }] }),
    exhausted({ windows: [{ status: "exhausted", resets_at: "soon" }] }),
    exhausted({
      windows: [
        { status: "exhausted", resets_at: past },
        { status: "low", resets_at: future },
      ],
    }),
    exhausted({
      windows: [
        { status: "exhausted", resets_at: past },
        { status: "low", resets_at: past },
      ],
    }),
    exhausted({
      windows: [{ status: "exhausted", resets_at: past }, { status: "low" }],
    }),
    exhausted({ windows: [{ status: "ok", resets_at: future }], resets_at: past }),
    exhausted({ windows: "none", exhausted_until: past }),
    exhausted({ windows: [5, "x", { status: "exhausted", resets_at: past }] }),
    exhausted({ exhausted_until: past, windows: [{ status: "exhausted", resets_at: at(-60) }] }),
    exhausted({ exhausted_until: 5 }),
    { status: "EXHAUSTED", exhausted_until: past },
    { status: "Exhausted", resets_at: past },
    { status: "LOW" },
    ...scopeGrid(),
  ];
};

void test("the scope and provider state match Python", () => {
  const { path, assets } = catalogAt("scope", models);
  const cases = withClocks(scopes().map((scope) => ({ scope })));
  compare(
    "scope",
    cases,
    python("scope", cases, path, assets),
    (item) => {
      const state = scopeState(toMap(item.scope) as YamlMap, clockOf(item));
      return [state.status, state.expired];
    },
    (item) => JSON.stringify(item.scope).includes('"exhausted_until":5'),
  );
  const pools: Case[] = [
    { providers: [{ id: "lab" }] },
    { providers: [{ id: "LAB", status: "exhausted", resets_at: at(-5) }] },
    { providers: [{ id: "other" }, { id: "lab", status: "exhausted", resets_at: at(50) }] },
    { providers: [{ id: "lab", status: "low", groups: [{ name: "g" }] }] },
    { providers: [{ id: "lab" }, { id: "LAB" }] },
    { providers: [{ id: "lab", aliases: ["x"] }] },
    { providers: [] },
    { providers: "none" },
    { providers: 5 },
    { providers: { a: 1 } },
    { providers: [{ id: 7, status: "exhausted" }, "text", { name: "n" }] },
    {},
  ];
  const providerCases = withClocks(
    pools.flatMap((assetsMap) =>
      ["lab", "LAB", "Other", "missing", ""].map((provider) => ({ assets: assetsMap, provider })),
    ),
  );
  compare(
    "provider",
    providerCases,
    python("provider", providerCases, path, assets),
    (item) => {
      const state = providerState(
        toMap(item.assets) as YamlMap,
        item.provider as string,
        clockOf(item),
      );
      return [state.pool, state.status, state.expired];
    },
    (item) => JSON.stringify(item.assets).includes("aliases"),
  );
});

/** Lock end times around `now` for one or two spellings of a model, in both key orders. */
function lockGrid(): Case[] {
  const ends = [at(-30), at(0), at(90), "soon"];
  const grid: Case[] = [];
  for (const first of ends) {
    grid.push({ exhausted_models: { "strong-1": first } });
    for (const second of ends) {
      grid.push({ exhausted_models: { "strong-1": first, strong: second } });
      grid.push({ exhausted_models: { strong: first, "strong-1": second } });
    }
  }
  for (const first of ends)
    for (const second of ends)
      for (const third of ends)
        grid.push({ exhausted_models: { "named-15": first, fancy: second, "Fancy Name": third } });
  return grid;
}

void test("model locks match Python", () => {
  const { path, assets, catalog } = catalogAt("lock", models);
  const found = (id: unknown): CatalogModel | undefined =>
    (catalog.get("models") as CatalogModel[]).find((model) => model.get("id") === id);
  const groups: (Case | null)[] = [
    null,
    {},
    { exhausted_models: "none" },
    { exhausted_models: {} },
    { exhausted_models: { "strong-1": at(60) } },
    { exhausted_models: { "strong-1": at(-60) } },
    { exhausted_models: { Strong: at(60), "weak-2": at(-1) } },
    { exhausted_models: { "strong-1": "soon" } },
    { exhausted_models: { "strong-1": "soon", strong: at(30) } },
    { exhausted_models: { "strong-1": at(-10), strong: at(-20) } },
    { exhausted_models: { "Fancy Name": at(5), other: at(5) } },
    { exhausted_models: { "lab/routed-12": at(5) } },
    ...lockGrid(),
  ];
  const mids = ["strong-1", "strong", "STRONG", "weak-2", "unknown", "Fancy-Name", "routed-12", ""];
  const cases = withClocks(
    groups.flatMap((group) =>
      mids.flatMap((mid) =>
        [undefined, "strong-1", "weak-2", "named-15", "lab/routed-12"].map((model) => ({
          ...(group === null ? {} : { group }),
          mid,
          ...(model === undefined ? {} : { model }),
        })),
      ),
    ),
  );
  compare("lock", cases, python("lock", cases, path, assets), (item) => {
    const lock = modelLock(
      item.group === undefined ? undefined : (toMap(item.group) as YamlMap),
      item.mid as string,
      found(item.model),
      clockOf(item),
    );
    return lock === undefined ? null : [lock.until ?? null, lock.expired];
  });
});

const modelIds = [undefined, "strong-1", "weak-2", "named-15", "lab/routed-12", "dup-13"];
const mids = [
  "strong-1",
  "strong",
  "STRONG-1",
  "  strong ",
  "weak-2",
  "routed-12",
  "lab/routed-12",
  "acme/strong-1",
  "Fancy-Name",
  "shared",
  "none",
  "unknown",
  "unknown-9",
  "acme:unknown-9",
  "acme:unknown-9-20260101",
  "acme/unknown-9-20260101",
  "strong-1-20260101",
  "",
];

const pools = (): Case[] => [
  {},
  { policy: "preserve" },
  { policy: "ending" },
  { policy: "spend-first" },
  { policy: "weird" },
  { policy: 5 },
  { policy: null },
  { groups: [] },
  { groups: "none" },
  { groups: [5] },
  { groups: [{ name: "strong-1" }] },
  { groups: [{ name: "strong-1", policy: "avoid" }] },
  { groups: [{ name: "g", models: ["strong", "weak-2"], policy: "preserve" }] },
  { policy: "ending", groups: [{ name: "g", models: ["strong"], policy: "normal" }] },
  { groups: [{ name: "g", models: ["strong"], policy: "ending" }], policy: "spend-first" },
  { groups: [{ name: "g", models: [5], policy: "preserve" }] },
  { groups: [{ name: "g", models: "strong" }] },
  {
    groups: [
      { name: "g", models: [] },
      { name: "named-15", policy: "preserve" },
    ],
  },
  { groups: [{ models: [], policy: "preserve" }] },
  { groups: [{ name: 5, models: [], policy: "preserve" }] },
  { groups: [{ name: "strong-1", unprobed: true, policy: "avoid" }] },
  { groups: [{ name: "strong-1" }, { name: "strong-1", policy: "preserve" }] },
  { groups: [{ name: "none" }] },
  { groups: [{ name: "strong-1", models: ["weak-2"], policy: "preserve" }] },
  { policy: "weird", groups: [{ name: "strong-1", policy: "normal" }] },
  { policy: "normal", groups: [{ name: "strong-1", policy: "weird" }] },
  { groups: [{ models: [], policy: "preserve" }, { name: "weak-2" }] },
  { groups: [{ name: "g", models: ["strong"], policy: 5 }] },
  ...policyGrid(),
];

const POLICIES: unknown[] = [
  undefined,
  "ending",
  "spend-first",
  "normal",
  "preserve",
  "avoid",
  "weird",
  "AVOID",
  "Preserve",
  5,
  null,
];

/** Every pool policy against every policy of a group that covers the model. */
function policyGrid(): Case[] {
  const grid: Case[] = [];
  for (const own of POLICIES)
    for (const covering of POLICIES) {
      const pool: Case = { groups: [{ name: "g", models: ["strong"] }] };
      if (own !== undefined) pool.policy = own;
      if (covering !== undefined) ((pool.groups as Case[])[0] as Case).policy = covering;
      grid.push(pool);
    }
  return grid;
}

void test("model groups and policies match Python", () => {
  const { path, assets, catalog } = catalogAt("policy", models);
  const found = (id: unknown): CatalogModel | undefined =>
    (catalog.get("models") as CatalogModel[]).find((model) => model.get("id") === id);
  const withModels = pools().flatMap((pool) =>
    mids.flatMap((mid) =>
      modelIds.map((model) => ({ pool, mid, ...(model === undefined ? {} : { model }) })),
    ),
  );
  compare(
    "group",
    withModels,
    python("group", withModels, path, assets),
    (item) =>
      modelGroup(toMap(item.pool) as YamlMap, item.mid as string, found(item.model)) ?? null,
    (item) =>
      JSON.stringify(item.pool).includes('"models":[5]') ||
      JSON.stringify(item.pool).includes('"name":5'),
  );
  const avoids: Case[] = [
    {},
    { preferences: { models: { avoid: ["strong-1"] } } },
    { preferences: { models: { avoid: ["Strong", "  ", 5] } } },
    { preferences: { models: { avoid: ["acme/unknown-9"] } } },
    { preferences: { models: { avoid: ["unknown-9-20260101"] } } },
    { preferences: { models: { avoid: ["shared"] } } },
    { preferences: { models: { avoid: "strong-1" } } },
    { preferences: { models: { avoid: [] } } },
    { preferences: { models: { avoid: ["vendor/Fancy Name"] } } },
  ];
  const cases: Case[] = [];
  for (const pool of pools())
    for (const mid of mids)
      for (const model of modelIds)
        for (const assetsMap of avoids.slice(0, model === undefined ? 9 : 3))
          cases.push({ pool, mid, assets: assetsMap, ...(model === undefined ? {} : { model }) });
  for (const [index, item] of cases.entries())
    if (index % 7 === 0) item.group = { policy: "preserve" };
  for (const [index, item] of cases.entries()) if (index % 11 === 0) item.group = { name: "g" };
  const resolve = resolver(catalog);
  compare(
    "policy",
    cases,
    python("policy", cases, path, assets),
    (item) =>
      modelPolicy(
        toMap(item.pool) as YamlMap,
        item.mid as string,
        found(item.model),
        item.group === undefined ? undefined : (toMap(item.group) as YamlMap),
        avoidMatch(toMap(item.assets) as YamlMap, resolve),
      ),
    (item) =>
      JSON.stringify(item.pool).includes('"models":[5]') ||
      JSON.stringify(item.pool).includes('"name":5'),
  );
});

/** Override maps listing two or three spellings of one model in every key order. */
function overrideGrid(): Case[] {
  const keys = ["strong-1", "strong", "STRONG-1", "acme/strong-1"];
  const values = [["low"], ["high"], ["medium"]];
  const grid: Case[] = [];
  const build = (order: string[], rotate: number): Case => {
    const entries: Record<string, string[]> = {};
    for (const [place, key] of order.entries())
      entries[key] = values[(place + rotate) % 3] as string[];
    return { model_efforts: entries };
  };
  for (const first of keys)
    for (const second of keys) {
      if (second === first) continue;
      for (const rotate of [0, 1, 2]) grid.push(build([first, second], rotate));
      for (const third of keys) {
        if (third === first || third === second) continue;
        for (const rotate of [0, 1]) grid.push(build([first, second, third], rotate));
      }
    }
  return grid;
}

void test("per-model effort overrides match Python", () => {
  const { path, assets, catalog } = catalogAt("efforts", models);
  const found = (id: unknown): CatalogModel | undefined =>
    (catalog.get("models") as CatalogModel[]).find((model) => model.get("id") === id);
  const overrides: Case[] = [
    {},
    { model_efforts: {} },
    { model_efforts: "none" },
    { model_efforts: { "strong-1": ["high"] } },
    { model_efforts: { strong: ["low"] } },
    { model_efforts: { "STRONG-1": ["low"] } },
    { model_efforts: { "acme/strong-1": ["medium"] } },
    { model_efforts: { shared: ["low"] } },
    { model_efforts: { "STRONG-1": ["medium"], strong: ["low"] } },
    { model_efforts: { strong: ["low"], "STRONG-1": ["medium"] } },
    { model_efforts: { "weak-2": null, "strong-1": ["high"] } },
    { model_efforts: { "Fancy Name": ["low"], "named-15": ["high"] } },
    { model_efforts: { unknown: ["low"], routed: ["low"] } },
    { model_efforts: { "routed-12": ["low"] } },
    { model_efforts: { "lab/routed-12": [], strong: ["x"] } },
    ...overrideGrid(),
  ];
  const cases = overrides.flatMap((pool) =>
    mids.flatMap((mid) => modelIds.slice(1).map((model) => ({ pool, mid, model }))),
  );
  const resolve = resolver(catalog);
  compare("efforts", cases, python("efforts", cases, path, assets), (item) => {
    const model = found(item.model);
    if (model === undefined) return null;
    const entry = effortsEntry(toMap(item.pool) as YamlMap, item.mid as string, model, resolve);
    return entry === undefined ? null : [entry.key, entry.offered ?? null];
  });
});
