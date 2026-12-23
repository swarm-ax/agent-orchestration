// Differential test against the Python oracle for the independence a certification judges a ref's
// rounds under (A1b, Part of #617): `resolve_review_model(accept_norm=True)` and `disqualified_runs`
// over the bundled catalog, temp catalogs with norm ties and cross-family aliases, and a local
// overlay; and the author runs the reader reads, a superset of `_review_author_runs` with roles
// implementer and orchestrator for every ref, repository name and alias map.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { loadCatalog } from "../../reviewer-selection/entry.ts";
import { disqualifiedRuns, ledgerAuthors } from "./independence.ts";
import { modelId, resolveReviewModel } from "./review-models.ts";
import { compare, python, root, runId, sample } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

type Row = Record<string, unknown>;
const temp = mkdtempSync(join(tmpdir(), "ao-independence-"));
const BUNDLED = join(root, "skills/agent-orchestration/catalog.yaml");
const ASSETS = join(temp, "assets.yaml");
const catalog = (name: string, lines: readonly string[]): string => {
  const path = join(temp, name);
  writeFileSync(path, ["models:", ...lines, ""].join("\n"));
  return path;
};
// Norm ties: two ids one norm apart, an id whose norm another model's alias outranks, a spaced id
// only its norm names, and models one family apart under an alias.
const NORM = catalog("norm.yaml", [
  "  - {id: gpt-6.3, family: openai}",
  "  - {id: gpt_6_3, family: openai}",
  "  - {id: foo_bar, family: alpha}",
  "  - {id: foo-bar-x, family: beta, aliases: [foo-bar]}",
  "  - {id: Big Model, family: gamma}",
  "  - {id: alpha.beta, family: delta}",
  "  - {id: solo, family: delta, aliases: [Solo-Alias]}",
  "  - {id: twin, family: delta}",
  "  - {id: twin-mini, family: delta}",
  "  - {id: other, family: epsilon, aliases: [solo]}",
  "  - {id: kin, family: epsilon}",
  "  - {id: nofam, family: ''}",
  "  - {family: delta, aliases: [nameless]}",
]);
const LOCAL = join(temp, "local");
mkdirSync(LOCAL);
writeFileSync(
  join(LOCAL, "catalog.local.yaml"),
  [
    "models:",
    "  - {id: claude-opus-5-5-mini, family: anthropic}",
    "  - {id: local-distinct, family: anthropic, review_distinct: true}",
    "  - {id: claude-sonnet-5-5, family: anthropic, aliases: [sonnet-local]}",
    "",
  ].join("\n"),
);
const CATALOGS = [
  [BUNDLED, ASSETS],
  [NORM, ASSETS],
  [BUNDLED, join(LOCAL, "assets.yaml")],
] as const;

const NAMES = [
  "gpt-6-3-astra",
  "GPT-6.3-astra",
  " openai/gpt-6-3-astra ",
  "claude-opus-5-5",
  "Claude-Opus-5.5",
  "anthropic:claude-opus-5-5",
  "claude-sonnet-5-5",
  "sonnet-local",
  "local-distinct",
  "claude-opus-5-5-mini",
  "gemini-4-neon",
  "gpt-6-3",
  "gpt-6.3",
  "gpt_6_3",
  "foo-bar",
  "foo_bar",
  "big-model",
  "Big Model",
  "alpha-beta",
  "alpha.beta",
  "solo",
  "Solo-Alias",
  "twin",
  "twin-mini",
  "other",
  "kin",
  "nofam",
  "nameless",
  "",
  "  ",
  "nope",
];
const RELATIONS = [undefined, "same-family", "cross-family", "same family"];

/** A recorded round as `disqualified_runs` reads it; an undefined field is left out. */
const roundArb = fc
  .record({
    implementer: fc.oneof(
      { weight: 9, arbitrary: fc.constantFrom(...NAMES) },
      { weight: 1, arbitrary: fc.constantFrom(undefined, 7, null) },
    ),
    model: fc.oneof(
      { weight: 9, arbitrary: fc.constantFrom(...NAMES) },
      { weight: 1, arbitrary: fc.constantFrom(undefined, ["x"]) },
    ),
    relation: fc.constantFrom(...RELATIONS),
    run_id: fc.oneof(
      { weight: 8, arbitrary: runId },
      { weight: 1, arbitrary: fc.constantFrom(undefined, 3) },
    ),
  })
  .map((fields) => JSON.parse(JSON.stringify({ event: "review-round", ...fields })) as Row);

// Pairs that reach each branch: a fresh cross-family pair, a same-model pair spelled by its id and
// by another spelling, a same-family pair without its relation, and an alias across families.
const round =
  (run: string) =>
  ([model, implementer, relation]: readonly string[]): Row[] => [
    { event: "review-round", run_id: run, model, implementer, relation },
  ];
const EDGES: readonly Row[][] = [
  ["gpt-6-3-astra", "claude-opus-5-5", "cross-family"],
  ["claude-opus-5-5", "claude-opus-5-5", "same-family"],
  ["Claude-Opus-5.5", "claude-opus-5-5", "same-family"],
  ["claude-opus-5-5", "Claude-Opus-5.5", "same-family"],
  ["claude-sonnet-5-5", "claude-opus-5-5", "cross-family"],
  ["claude-sonnet-5-5", "claude-opus-5-5", "same-family"],
  ["nope", "claude-opus-5-5", "cross-family"],
].map(round("r1"));
const NORM_EDGES: readonly Row[][] = [
  ["other", "solo", "cross-family"],
  ["twin-mini", "twin", "same-family"],
  ["kin", "solo", "cross-family"],
  ["kin", "nofam", "cross-family"],
  ["foo-bar", "alpha-beta", "cross-family"],
].map(round("r2"));

const BODY = String.raw`
policy = mod("orch_review_policy")
models = mod("orch_review_models")
def resolved(path, assets, value):
    model = models.resolve_review_model(core.load_catalog_with_local(path, assets), value, accept_norm=True)
    return None if model is None else model["id"]
def disqualified(path, assets, rows):
    catalog = core.load_catalog_with_local(path, assets)
    return list(policy.disqualified_runs(core, rows, lambda: catalog))
OPS = {"resolved": resolved, "disqualified": disqualified}
`;

const resolved = (path: unknown, assets: unknown, value: unknown) => {
  const model = resolveReviewModel(loadCatalog(String(path), String(assets)), value, true);
  return model === undefined ? null : modelId(model);
};
const disqualified = (path: unknown, assets: unknown, rows: unknown) =>
  disqualifiedRuns(rows as Row[], () => loadCatalog(String(path), String(assets)));

void test("disqualified_runs and resolve_review_model(accept_norm=True) match the Python oracle (A1b)", () => {
  const catalogs = fc.constantFrom(...CATALOGS);
  const ops: Op[] = [
    ...EDGES.map((rows): Op => ["disqualified", BUNDLED, ASSETS, rows]),
    ...NORM_EDGES.map((rows): Op => ["disqualified", NORM, ASSETS, rows]),
    ...NAMES.flatMap((name) => CATALOGS.map((pair): Op => ["resolved", ...pair, name])),
    ...sample(
      fc.tuple(catalogs, fc.array(roundArb, { minLength: 1, maxLength: 4 })),
      260,
      617_21,
    ).map(([pair, rows]): Op => ["disqualified", ...pair, rows]),
  ];
  assert.ok(ops.length >= 300, `${ops.length} ops`);
  compare(ops, { resolved, disqualified }, BODY, [
    '["ok","gpt-6-3-astra"]',
    '["ok","Big Model"]',
    '["ok","alpha.beta"]',
    '["ok","local-distinct"]',
    '["ok",null]',
    '["ok",["r1"]]',
    '["ok",["r2"]]',
    '["ok",[]]',
  ]);
});

const ROLES = [undefined, "implementer", "orchestrator", "reviewer", "unknown", "Implementer", "x"];
const ledgerRowArb = fc
  .record({
    event: fc.constantFrom("self-review", "complete", "select", "review-round", "scope"),
    role: fc.constantFrom(...ROLES),
    run_id: fc.option(runId, { nil: undefined }),
    worker_run: fc.option(runId, { nil: undefined, freq: 3 }),
    repo: fc.constantFrom(undefined, "r", "o/r", "other", "R"),
    ref: fc.constantFrom(undefined, "v1", "V1", "refs/heads/v1", "v2", "PR-1"),
  })
  .map((fields) => JSON.parse(JSON.stringify(fields)) as Row);
const QUERIES = [
  ["v1", ["r"], {}],
  ["v1", ["r", "o/r"], {}],
  ["v2", ["other"], { other: "r" }],
  ["PR-1", ["r"], { R: "r", "o/r": "r" }],
  ["refs/heads/v1", ["R"], {}],
] as const;

const AUTHORS = String.raw`
def authors(path, ref, names, aliases):
    return sorted(rounds._review_author_runs(core, path, ref, set(names), aliases, strict=False,
                                              roles=("implementer", "orchestrator")))
OPS = {"authors": authors}
`;

void test("the author runs the reader reads hold every run _review_author_runs names (A1b)", () => {
  const ledgers = sample(fc.array(ledgerRowArb, { minLength: 1, maxLength: 8 }), 120, 617_22);
  const ops: Op[] = [];
  const read: Set<string>[] = [];
  for (const [at, rows] of ledgers.entries()) {
    const path = join(temp, `authors-${at}.jsonl`);
    writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    read.push(ledgerAuthors(path));
    for (const query of QUERIES) ops.push(["authors", path, ...query]);
  }
  const answers = python(AUTHORS, ops);
  let named = 0;
  for (const [index, answer] of answers.entries()) {
    const [kind, runs] = answer as [string, string[]];
    assert.equal(kind, "ok", JSON.stringify(ops[index]));
    const superset = read[Math.floor(index / QUERIES.length)] ?? new Set();
    for (const run of runs) assert.ok(superset.has(run), `${run} in ${JSON.stringify(ops[index])}`);
    if (runs.length > 0) named++;
  }
  assert.ok(named >= 40, `${named} of ${answers.length} queries name a run`);
});
