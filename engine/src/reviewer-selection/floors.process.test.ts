import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  authorFloor,
  Defer,
  exposedModels,
  harnessAliases,
  providerState,
  usableModels,
  loadCatalog,
  reviewerComplexity,
  reviewerFloor,
} from "./entry.ts";
import type { Catalog } from "./entry.ts";
import { exposedModels as bareExposedModels } from "./exposed.ts";

// Differential parity for the reviewer floor and the offered-model list: each case runs the Python
// function and the TS port on the same input. Malformed input must fail with an action.
const root = new URL("../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");

const DRIVER = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import orch
reviewer = orch._sibling_module("orch_dispatch_reviewer")
receipts = orch._sibling_module("orch_selection_receipts")
scope = orch._sibling_module("orch_scope")
def enc(v):
    if isinstance(v, dict): return ["$map", [[k, enc(x)] for k, x in v.items()]]
    if isinstance(v, (list, tuple)): return [enc(x) for x in v]
    return v
job = json.load(sys.stdin)
op, cases = job["op"], job["cases"]
catalog = orch.load_catalog_with_local(job["catalog"], job["assets"])
def view(raw): return orch._sibling_module("orch_assets").effective_asset_view(raw, None)
def run(case):
    if op == "floor":
        return orch._author_reviewer_floor(catalog, view(case["assets"]), case.get("author"), risk=case["risk"], complexity=case.get("complexity"))
    scope._scope_receipts = lambda *a, **k: iter(case["rows"])
    if op == "complexity":
        return receipts.reviewer_complexity(orch, "p", "r", "x", {}, case.get("base"), case.get("head"))
    if op == "reviewer_floor":
        return receipts.reviewer_floor(orch, catalog, view(case["assets"]), case.get("author"), risk=case["risk"], path="p", repo="r", ref="x",
                                       aliases={}, base=case.get("base"), head=case.get("head"))
    if op == "exposed":
        # The harness view is built before the function runs, so a duplicate pool fails even without offers.
        return enc(reviewer._exposed_review_models(orch, catalog, view(case["assets"]), case["available"]))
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

const scratch = mkdtempSync(join(tmpdir(), "reviewer-floors-"));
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
  - id: emergency-3
    scores: {max: 60, ultra: 65}
  - id: none-4
  - id: empty-5
    scores: {}
  - id: text-6
    scores: {low: fast, high: 58}
  - id: bool-7
    scores: {low: true, high: 12}
  - id: top-8
    scores: {high: 80}
  - id: edge-9
    scores: {high: 57}
  - id: edge-10
    scores: {high: 49.9}
  - id: list-11
    scores: [1, 2]
  - id: digits-12
    scores: {high: ٥٢}
`;
const variants = [
  ["default", models],
  ["custom", `emergency_efforts: [high]\n${models}`],
  ["empty-list", `emergency_efforts: []\n${models}`],
  ["null-efforts", `emergency_efforts:\n${models}`],
  ["map-efforts", `emergency_efforts: {low: 1}\n${models}`],
  ["string-efforts", `emergency_efforts: max\n${models}`],
] as const;

const authors: unknown[] = [
  undefined,
  null,
  5,
  "strong-1",
  "strong @ high",
  "weak-2",
  "emergency-3",
  "none-4",
  "empty-5",
  "text-6",
  "bool-7",
  "top-8",
  "edge-9",
  "edge-10",
  "list-11",
  "digits-12",
  "unknown",
  "",
  { model: "strong-1" },
  { model: "top-8" },
  { model: 5 },
  {},
  "strong-1 and weak-2",
  ["strong-1"],
];
const risks = ["low", "medium", "high", "other"];
const complexities: unknown[] = [
  undefined,
  null,
  "trivial",
  "standard",
  "hard",
  "frontier",
  "other",
  5,
  true,
  ["hard"],
  {},
];
const preferences: Record<string, unknown>[] = [
  {},
  { preferences: {} },
  { preferences: { tier_floors: { T1: 10 } } },
  { preferences: { tier_floors: { T4: 70, T3: 60.5 } } },
  { preferences: { tier_floors: {} } },
  { preferences: { tier_floors: null } },
  { preferences: { tier_floors: ["x"] } },
  { preferences: { tier_floors: { T4: "high" } } },
  { preferences: { tier_floors: { T2: null } } },
  { preferences: { tier_floors: { T3: true } } },
  { preferences: { tier_floors: { T9: 1 } } },
];

void test("the author and reviewer floors match Python", () => {
  for (const [name, text] of variants) {
    const { path, assets, catalog } = catalogAt(`floor-${name}`, text);
    const cases: Case[] = [];
    for (const author of authors)
      for (const complexity of complexities)
        for (const risk of risks)
          cases.push({
            assets: preferences[cases.length % preferences.length],
            author,
            risk,
            complexity,
          });
    // Every author with every preference shape, once.
    for (const author of authors)
      for (const assetsMap of preferences) cases.push({ assets: assetsMap, author, risk: "high" });
    compare(
      `floor ${name}`,
      cases,
      python("floor", cases, path, assets),
      (item) =>
        authorFloor(
          catalog,
          toMap(item.assets) as YamlMap,
          toMap(item.author),
          item.risk as string,
          toMap(item.complexity),
        ),
      // Python allows some nonnumeric floors. Native selection refuses them when it needs a number.
      (item) => ["true", '"high"'].some((needle) => JSON.stringify(item.assets).includes(needle)),
    );
  }
});

void test("the reviewer complexity picks the exact range, else the general row", () => {
  const { path, assets, catalog } = catalogAt("complexity", models);
  const row = (extra: Case): Case => ({ role: "reviewer", complexity: "hard", ...extra });
  const rowSets: Case[][] = [
    [],
    [row({})],
    [row({ complexity: "standard" }), row({ complexity: "hard" })],
    [row({ base: "b1", head: "h1", complexity: "trivial" }), row({ complexity: "standard" })],
    [row({ base: "b1", head: "h1", complexity: "trivial" })],
    [row({ base: "b2", head: "h2", complexity: "trivial" }), row({ complexity: "frontier" })],
    [row({ base: "b1", complexity: "trivial" }), row({ complexity: "standard" })],
    [row({ head: "h1", complexity: "trivial" })],
    [row({ base: null, head: null, complexity: "frontier" })],
    [row({ role: "implementer", complexity: "trivial" }), row({ role: "orchestrator" })],
    [
      row({ role: undefined, complexity: "trivial" }),
      row({ complexity: "weird" }),
      row({ complexity: 5 }),
    ],
    [row({ complexity: ["hard"] })],
    [row({ base: "", head: "h1", complexity: "trivial" }), row({ complexity: "standard" })],
    [
      row({ base: "b1", head: "h1", complexity: "trivial" }),
      row({ base: "b1", head: "h1", complexity: "frontier" }),
    ],
  ];
  const ranges = [
    {},
    { base: "b1", head: "h1" },
    { base: "b1" },
    { base: "", head: "" },
    { base: "", head: "h1" },
    { base: "b2", head: "h2" },
  ];
  const cases: Case[] = [];
  for (const rows of rowSets) for (const range of ranges) cases.push({ rows, ...range });
  compare(
    "complexity",
    cases,
    python("complexity", cases, path, assets),
    (item) =>
      reviewerComplexity(
        (item.rows as Case[]).map((entry) => toMap(entry) as YamlMap),
        item.base as string | undefined,
        item.head as string | undefined,
      ) ?? null,
  );
  const withFloor = cases.flatMap((item) =>
    ["low", "high"].map((risk) => ({ ...item, risk, assets: {}, author: "strong-1" })),
  );
  compare("reviewer floor", withFloor, python("reviewer_floor", withFloor, path, assets), (item) =>
    reviewerFloor(catalog, new Map(), toMap(item.author), {
      risk: item.risk as string,
      base: item.base as string | undefined,
      head: item.head as string | undefined,
      rows: (item.rows as Case[]).map((entry) => toMap(entry) as YamlMap),
    }),
  );
});

void test("the offered models match Python", () => {
  const { path, assets, catalog } = catalogAt(
    "exposed",
    `${models}  - id: lab/routed-12\n    aliases: [routed-12]\n  - id: dup-13\n    aliases: [shared]\n  - id: dup-14\n    aliases: [shared]\n`,
  );
  const pools: Record<string, unknown>[] = [
    {},
    { providers: [] },
    { providers: [{ id: "lab" }, { id: "Other", policy: "avoid" }] },
    { providers: [{ id: "LAB" }] },
    { providers: [{ id: "lab" }, { id: "LAB" }] },
    { providers: [{ id: "lab", aliases: ["x"] }] },
    { providers: [{ id: "lab", aliases: [] }] },
    { providers: [{ id: "" }, "text", 5, { name: "n" }, { id: 7 }] },
    { providers: "none" },
    { providers: [{ id: "other" }] },
    { providers: [{ id: "" }, { id: "" }, { id: "lab" }] },
    { providers: [{ id: "caf\u00e9" }] },
  ];
  const offers: (string[] | null)[] = [
    null,
    [],
    ["lab:strong-1"],
    ["lab:strong"],
    ["lab:lab/routed-12"],
    ["lab:routed-12"],
    ["x:routed-12"],
    ["LAB:routed-12"],
    ["other:routed-12"],
    ["lab:shared"],
    ["lab:unknown"],
    ["strong-1"],
    [":strong-1"],
    ["lab:"],
    ["lab: strong-1 "],
    ["lab:acme/strong-1", "lab:weak-2", "x:weak-2"],
    ["lab:strong-1:extra"],
    ["caf\u00e9:routed-12"],
    [" lab :routed-12"],
  ];
  const cases: Case[] = [];
  for (const assetsMap of pools)
    for (const available of offers) cases.push({ assets: assetsMap, available });
  compare(
    "exposed",
    cases,
    python("exposed", cases, path, assets),
    (item) =>
      exposedModels(
        catalog,
        toMap(item.assets) as YamlMap,
        (item.available as string[] | null) ?? undefined,
      ) ?? null,
  );
});

void test("unsupported provider views defer and malformed provider views refuse", () => {
  const { catalog } = catalogAt("aliases", models);
  for (const [input, message] of [
    [{ harnesses: {} }, "per-harness settings"],
    [{ providers: [{ id: "lab", aliases: { local: ["x"] } }] }, "provider aliases by harness"],
    [{ providers: [{ id: "lab", aliases: ["bad@alias"] }] }, "an invalid provider alias"],
    [{ providers: [{ id: "lab", aliases: ["X"] }, { id: "x" }] }, "an ambiguous provider alias"],
    [
      {
        providers: [
          { id: "lab", aliases: ["X"] },
          { id: "second", aliases: ["x"] },
        ],
      },
      "an ambiguous provider alias",
    ],
    [{ providers: [{ id: "lab" }, { id: "LAB" }] }, "reviewer selection: duplicate provider ID"],
  ] as const) {
    assert.throws(
      () => exposedModels(catalog, toMap(input) as YamlMap, []),
      (e) =>
        message === "per-harness settings" || message === "provider aliases by harness"
          ? e instanceof Defer && e.message === message
          : e instanceof Error &&
            !(e instanceof Defer) &&
            e.message.includes(message) &&
            e.message.includes("\naction:"),
    );
  }
});

void test("alias validation permits repeated spellings for the same pool", () => {
  const { catalog } = catalogAt("same-pool-aliases", models);
  const assets = toMap({ providers: [{ id: "lab", aliases: ["lab", "x", "X"] }] }) as YamlMap;
  assert.equal(exposedModels(catalog, assets, ["x:strong-1"])?.length, 1);
});

void test("malformed offers and provider schemas fail before selection", () => {
  const { catalog } = catalogAt("malformed-offers", models);
  const now = { ms: 0, offsetMinutes: 0 };
  const offers = ["lab:strong-1", null] as unknown as string[];
  for (const run of [
    () => exposedModels(catalog, new Map(), offers),
    () => bareExposedModels(catalog, new Map(), offers),
    () => usableModels(catalog, new Map(), offers, now),
  ]) {
    assert.throws(run, pythonRegex(String.raw`offer is not a string\naction:.*provider:model`));
  }
  assert.throws(
    () => providerState(new Map([["providers", 5]]), "lab", now),
    pythonRegex(String.raw`providers is not iterable\naction:.*assets.yaml`),
  );
  const aliases = toMap({ providers: [{ id: "lab", aliases: false }] }) as YamlMap;
  assert.throws(
    () => exposedModels(catalog, aliases, []),
    pythonRegex(String.raw`invalid provider alias list.*\naction:.*assets.yaml`),
  );
  const overlay = toMap({
    harnesses: {},
    providers: [{ id: "lab", aliases: { local: ["x"] } }],
  }) as YamlMap;
  assert.throws(
    () => harnessAliases(overlay, {}, "local"),
    (error) => error instanceof Defer && error.message === "per-harness settings",
  );
  const malformed = toMap({
    providers: [{ id: "lab", aliases: { local: ["bad@id"] } }],
  }) as YamlMap;
  assert.throws(
    () => harnessAliases(malformed, {}, "local"),
    pythonRegex(String.raw`invalid provider alias.*\naction:.*assets.yaml`),
  );
});
