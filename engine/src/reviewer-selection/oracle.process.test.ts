import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  discovery,
  families,
  family,
  implementerSpellings,
  loadCatalog,
  resolveImplementer,
  resolveModel,
} from "./entry.ts";
import type { CatalogModel } from "./entry.ts";
import { resolver } from "./resolve.ts";

// Differential parity: every case runs the Python function and the TS port on the same input.
// Successful cases use the oracle result and malformed inputs fail with an action.
const root = new URL("../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");
const realCatalog = join(root, "skills/agent-orchestration/catalog.yaml");

const DRIVER = String.raw`
import json, sys, types
sys.path.insert(0, sys.argv[1])
import orch_assets as assets, orch_core, orch_dispatch_reviewer as reviewer
models = assets._models
def enc(v):
    if isinstance(v, dict): return ["$map", [[k, enc(x)] for k, x in v.items()]]
    if isinstance(v, (list, tuple)): return [enc(x) for x in v]
    if isinstance(v, (set, frozenset)): return ["$set", sorted(v)]
    return v
def dec(v):
    if isinstance(v, dict): return {k: dec(x) for k, x in v.items()}
    return [dec(x) for x in v] if isinstance(v, list) else v
job = json.load(sys.stdin)
op, cases = job["op"], job["cases"]
catalog = assets.load_catalog_with_local(job["catalog"], job["assets"]) if job.get("catalog") else None
core = types.SimpleNamespace(review_family=models.review_family, _opt_str=orch_core._opt_str)
def run(case):
    if op == "load": return enc(assets.load_catalog_with_local(case["catalog"], case["assets"]))
    if op == "resolve": return enc(models._catalog_model_resolver(catalog)(case))
    if op == "spellings": return enc(list(models.implementer_spellings(case)))
    if op == "implementer": return enc(models.resolve_implementer(catalog, case))
    if op == "family": return enc(models.review_family(dec(case)))
    if op == "families": return enc(reviewer._review_families(core, dec(case)))
    if op == "discovery": return enc(reviewer._review_discovery(core, types.SimpleNamespace(**case)))
out = []
for case in cases:
    try: out.append({"ok": run(case)})
    except Exception as error: out.append({"error": type(error).__name__})
json.dump(out, sys.stdout)
`;

type Outcome = { ok: unknown } | { error: string };

function python(op: string, cases: unknown[], extra: Record<string, string> = {}): Outcome[] {
  const run = spawnSync("python3", ["-I", "-c", DRIVER, scripts], {
    input: JSON.stringify({ op, cases, ...extra }),
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as Outcome[];
}

/** The same encoding as the driver: maps as ["$map", pairs], sets as ["$set", sorted]. */
function enc(value: unknown): unknown {
  if (value instanceof Map)
    return ["$map", [...(value as Map<string, unknown>)].map(([key, item]) => [key, enc(item)])];
  if (value instanceof Set)
    return ["$set", [...(value as Set<string>)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))];
  if (Array.isArray(value)) return (value as unknown[]).map(enc);
  return value ?? null;
}

/** JSON objects become Maps, as the YAML parser makes them. */
function toMap(value: unknown): YamlValue {
  if (Array.isArray(value)) return value.map(toMap);
  if (value !== null && typeof value === "object")
    return new Map(Object.entries(value).map(([key, item]) => [key, toMap(item)]));
  return value as YamlValue;
}

function compare<T>(
  name: string,
  cases: T[],
  expected: Outcome[],
  run: (item: T) => unknown,
  allowsRefusal: (item: T) => boolean = () => false,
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

const scratch = mkdtempSync(join(tmpdir(), "reviewer-selection-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
const here = (name: string): string => join(scratch, name);

// A small catalog with every kind of spelling, plus the bundled one.
const small = here("small");
mkdirSync(small);
writeFileSync(
  join(small, "catalog.yaml"),
  `models:
  - id: acme-1
    name: Acme One
    aliases: [Acme, "acme one fast"]
    family: Acme
  - id: lab/strong-2
    name: Strong Two
    aliases: [strong-2-latest]
    family: lab
    rating: unrated
  - id: dup-3
    name: Dup
    aliases: [shared]
  - id: dup-4
    name: Dup Four
    aliases: [shared]
  - id: us.vendor.model-5
    name: Vendor Five
  - id: dated-6-20250101
    aliases: [dated-6-2025-02-03]
  - id: amb-a
    aliases: ["pre:acme-1"]
  - id: amb-b
    aliases: [pre-acme-1]
`,
);
const smallAssets = join(small, "assets.yaml");

const words = [
  "acme-1",
  "Acme",
  "acme one",
  "ACME-1",
  "lab/strong-2",
  "strong-2",
  "strong-2-latest",
  "STRONG-2-LATEST",
  "shared",
  "dup",
  "dated-6",
  "dated-6-20250101",
  "dated-6-2025-02-03",
  "us.vendor.model-5",
  "vendor.model-5",
  "model-5",
  "provider:acme-1",
  "provider/acme-1",
  "openai/lab/strong-2",
  "x:lab/strong-2",
  "a:b:acme-1",
  "unknown",
  "",
  "  ",
  "acme-1 @ high",
  "acme-1@high",
  "acme-1 @high extra",
  "acme-1 and dup-3",
  "acme-1 WITH x",
  "acme-1 WİTH dup-3",
  "acme-1 wıth dup-3",
  "IİıẞﬃΣς-latest",
  "acme-1+dup-3",
  "acme-1,dup-3",
  "acme-1;x",
  "a&b",
  "a|b",
  "acme-1\n",
  "acme-1-20250101",
  "acme-1-2025-01-01",
  "acme-1-20250101\n",
  "acme-1-latest",
  "Acme-1-LATEST",
  "acme-1 @",
  "@high",
  "acme-1 @ ",
  "acme-1 @@x",
  "acme\u00a01",
  "acme-1\u2003@\u2003high",
  "caf\u00e9",
  "\u212a",
  "pre:acme-1",
  "pre-acme-1",
  "-acme-1",
  "--acme-1--",
  "_acme_1_",
  "acme-1-",
  "  -acme-1 ",
  "x@y@z",
  "a @b @c",
  "dated-6-20250101-latest",
];

void test("resolution matches Python", () => {
  const catalog = loadCatalog(join(small, "catalog.yaml"), smallAssets);
  for (const [name, source] of [
    ["small", small],
    ["bundled", realCatalog],
  ] as const) {
    const path = name === "small" ? join(small, "catalog.yaml") : source;
    const cat = loadCatalog(path, smallAssets);
    const extra: string[] = [];
    for (const model of (cat.get("models") as CatalogModel[]).slice(0, 40)) {
      const names = [
        model.get("id"),
        model.get("name"),
        ...((model.get("aliases") as string[] | undefined) ?? []),
      ];
      for (const text of names.filter((item): item is string => typeof item === "string"))
        extra.push(
          text,
          text.toUpperCase(),
          `p:${text}`,
          `p/${text}`,
          `${text} @ high`,
          `${text}-20250101`,
          `${text}-latest`,
        );
    }
    const spellings = [...words, ...extra];
    const job = { catalog: path, assets: smallAssets };
    compare(`${name} resolve`, spellings, python("resolve", spellings, job), (text) =>
      resolveModel(cat, text),
    );
    compare(`${name} implementer`, spellings, python("implementer", spellings, job), (text) =>
      resolveImplementer(cat, text),
    );
    compare(`${name} spellings`, spellings, python("spellings", spellings), implementerSpellings);
  }
  for (const bad of [null, 5, undefined, ["a"]]) {
    assert.throws(() => resolveModel(catalog, bad), pythonRegex("action:.*model spelling"));
    assert.throws(
      () => resolver(catalog)(bad as unknown as string, false, true),
      pythonRegex("action:.*model spelling"),
    );
    assert.throws(
      () => implementerSpellings(bad as unknown as string),
      pythonRegex("action:.*implementer"),
    );
  }
});

void test("families and discovery match Python", () => {
  const models = [
    { id: "a", family: " Google " },
    { id: "b", family: "OPENAI", rating: "unrated" },
    { id: "c", family: "" },
    { id: "d", family: 5 },
    { id: "e" },
    { id: "f", family: "anthropic", rating: "rated" },
    { id: "g", family: "\t" },
    {},
  ];
  compare("family", models, python("family", models), (model) =>
    family(toMap(model) as CatalogModel),
  );
  const sets = [
    [],
    models.slice(0, 2),
    models,
    models.slice(4),
    models.filter((model) => model.family !== 5),
  ];
  compare("families", sets, python("families", sets), (set) =>
    families(toMap(set) as CatalogModel[]),
  );
  assert.equal(family(undefined), undefined);
  assert.deepEqual([...families(undefined)], []);
  const options = [
    {},
    { available: "a:b, c:d ,, " },
    { review_discovery: "x:y", available: "a:b" },
    { review_discovery: "", available: "a:b" },
    { review_discovery: 5, available: "a:b" },
    { review_discovery: null, available: null },
    { available: 7 },
    { available: ",,," },
    { available: "a:b,\u00a0c:d\u2003" },
  ];
  compare("discovery", options, python("discovery", options), (option) =>
    discovery({ reviewDiscovery: option.review_discovery, available: option.available }),
  );
});

function overlay(
  name: string,
  catalog: string,
  local: string | undefined,
): { catalog: string; assets: string } {
  const dir = here(name);
  mkdirSync(dir);
  writeFileSync(join(dir, "catalog.yaml"), catalog);
  if (local !== undefined) writeFileSync(join(dir, "catalog.local.yaml"), local);
  return { catalog: join(dir, "catalog.yaml"), assets: join(dir, "assets.yaml") };
}

const base = `index_versions:
  one: 1
emergency_efforts: [max]
quirks:
  a: {x: 1}
refusal_patterns:
  "*": [one, two]
  keep: [k]
models:
  - id: Alpha
    coordinator: true
    family: f1
  - id: beta
    coordinator: false
  - id: gamma-2
    name: Gamma
`;

void test("loadCatalog merges catalog.local.yaml as Python does", () => {
  const locals: [string, string | undefined, string?][] = [
    ["none", undefined],
    ["empty", ""],
    ["list", "- a\n- b\n"],
    [
      "models",
      "models:\n  - id: alpha\n    coordinator: false\n  - id: new-model\n  - id: routed:x\n    review_distinct: true\n  - id: ok-model\n    review_distinct: true\n  - id: BETA\n    family: z\n  - id: gamma-2\n    name: p/q\n    aliases: [us.vendor.x]\n",
    ],
    [
      "models-dup-bundled",
      "models:\n  - id: Alpha\n  - id: ALPHA\n    coordinator: false\n  - id: beta\n    review_distinct: true\n    aliases: [x.y]\n",
    ],
    [
      "merge",
      'index_versions:\n  two: 2\n  one: 3\nemergency_efforts: [ultra, max]\nquirks:\n  a: {y: 2}\n  b: 1\nrefusal_patterns:\n  "*": [two, three]\n  keep: notalist\n  new: [n]\n',
    ],
    ["quirks-scalar", "quirks: x\nrefusal_patterns: y\nindex_versions:\n"],
    ["quirks-null", "quirks:\nrefusal_patterns:\nemergency_efforts: []\n"],
    ["extras", "unknown: 1\nversion: 7\nmodels:\n"],
    ["bad-models", "models: x\n"],
    ["bad-model", "models:\n  - x\n"],
    ["no-id", "models:\n  - name: n\n"],
    ["numeric-id", "models:\n  - id: 5\n"],
    ["bad-spread", "index_versions: x\n"],
    ["bad-efforts", "emergency_efforts: abc\n"],
    ["bad-efforts-items", "emergency_efforts: [1, 2]\n"],
    ["efforts-map", "emergency_efforts: {low: true, high: true, max: 1}\n"],
    ["efforts-null", "emergency_efforts: [null, high, null, max]\n"],
    [
      "vouch-strip",
      'models:\n  - id: alpha\n    aliases: ["\x1fx.y"]\n  - id: beta\n    aliases: ["\x1f y.z"]\n  - id: gamma-2\n    name: "\x1fq.r"\n',
    ],
    [
      "vouch-non-ascii-space",
      'models:\n  - id: alpha\n    aliases: ["\ufeffx.y"]\n  - id: gamma-2\n    name: "\u00a0q.r"\n',
    ],
    ["crlf", "models:\r\n  - id: crlf-model\r\n    name: x\r\n"],
    ["proto", "models:\n  - id: p\n    __proto__: 1\nquirks:\n  __proto__: {a: 1}\n"],
  ];
  const cases = locals.map(([name, local]) => ({ name, ...overlay(`m-${name}`, base, local) }));
  cases.push({ name: "bad-bundled-list", ...overlay("b-badlist", "- a\n", undefined) });
  cases.push({ name: "bad-bundled-empty", ...overlay("b-empty", "", undefined) });
  cases.push({
    name: "bad-bundled-model",
    ...overlay("b-badmodel", "models:\n  - x\n", undefined),
  });
  cases.push({
    name: "bad-bundled-missing",
    catalog: here("nope.yaml"),
    assets: here("assets.yaml"),
  });
  cases.push({
    name: "dup-ids-in-bundled",
    ...overlay(
      "b-dup",
      "models:\n  - id: Foo\n  - id: foo\n    name: second\n",
      "models:\n  - id: FOo\n",
    ),
  });
  cases.push({ name: "bundled", catalog: realCatalog, assets: here("assets.yaml") });
  const expected = python(
    "load",
    cases.map(({ catalog, assets }) => ({ catalog, assets })),
  );
  compare(
    "load",
    cases,
    expected,
    ({ catalog, assets }) => loadCatalog(catalog, assets),
    // Native catalog validation refuses these configurable values Python coerces.
    ({ name }) => ["numeric-id", "bad-efforts", "bad-efforts-items"].includes(name),
  );
});

void test("malformed catalog model spellings produce a corrective action", () => {
  const { catalog, assets } = overlay(
    "bad-spelling",
    "models:\n  - id: model\n    aliases: [7]\n",
    undefined,
  );
  assert.throws(
    () => resolveModel(loadCatalog(catalog, assets), "model"),
    pythonRegex(String.raw`model spelling is not a string\naction:.*catalog.yaml`),
  );
});
