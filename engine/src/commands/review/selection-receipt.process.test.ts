// Differential test against the Python oracle for the receipt a review round's `--selection` names
// (A2a, Part of #617): the real `_load_selection` (orch_review_rounds) with `lookup`,
// `_valid_receipt`, `_ttl`, `_stale` and `bound_reviewer`, over ledgers, assets and catalogs written
// to a temp directory per op. Where Python prints a fresh select, a dispatch-check and retry, or
// takes a range only git matches, the port defers, which a test of its own checks.
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { Defer } from "./report-text.ts";
import {
  BODY,
  BOUND,
  ledger,
  local,
  NOW,
  OTHER,
  port,
  R,
  RECEIPT,
  rubric,
  SEL,
  without,
  type Args,
  type Files,
  type Row,
} from "./selection-harness.process.test.ts";
import { loadSelection } from "./selection-load.ts";
import { compare, python, sample, type Op } from "./turn-harness.process.test.ts";

/** One field of a receipt changed or dropped; most make it invalid, some keep it valid. */
const MUTATIONS: readonly [string, unknown][] = [
  ["ts", undefined],
  ["ts", null],
  ["ts", true],
  ["ts", ["2026-12-23T11:00:00+00:00"]],
  ["ts", "2026-12-23T06:00:00-05:00"],
  ["ts", "2026-12-23T16:30:00+05:30"],
  ["ts", "2026-12-23T11:00:00-00:00"],
  ["repo", 5],
  ["repo", undefined],
  ["ref", undefined],
  ["ref", 5],
  ["ref", null],
  ["role", "boss"],
  ["role", undefined],
  ["role", 7],
  ["complexity", undefined],
  ["complexity", "x"],
  ["complexity", null],
  ["complexity", "trivial"],
  ["risk", undefined],
  ["risk", "x"],
  ["risk", null],
  ["risk", "low"],
  ["provisional", "yes"],
  ["provisional", undefined],
  ["provisional", 1],
  ["provisional", false],
  ["service_tier", "slow"],
  ["service_tier", undefined],
  ["service_tier", "fast"],
  ["rubric", undefined],
  ["rubric", {}],
  ["rubric", rubric(1)],
  ["rubric", rubric(2)],
  ["rubric", rubric(3)],
  ["rubric", rubric(-1)],
  ["rubric", rubric("#1.0")],
  ["rubric", { ...rubric(0), extra: 1 }],
  ["rubric", "x"],
  ["rubric", rubric(true)],
  ["rubric", without(rubric(2), "deps")],
  ["rung", undefined],
  ["rung", "nope"],
  ["rung", 5],
  ["rung", "openai:gpt@turbo"],
  ["candidates", []],
  ["candidates", [OTHER, R]],
  ["candidates", [R, R]],
  ["candidates", R],
  ["candidates", [R, 5]],
  ["candidates", [R]],
  ["candidates", undefined],
  ["score_breakdown", undefined],
  ["score_breakdown", {}],
  ["score_breakdown", { [R]: {} }],
  ["score_breakdown", { [R]: 5, [OTHER]: { capability: 1 } }],
  ["score_breakdown", { [R]: { capability: 3 } }],
  ["score_breakdown", { [R]: { capability: "3" }, [OTHER]: { capability: 1 } }],
  ["score_breakdown", { [R]: { capability: null }, [OTHER]: { capability: 1 } }],
  ["score_breakdown", { [R]: { capability: true }, [OTHER]: { capability: 1 } }],
  [
    "score_breakdown",
    { [R]: { capability: "#1.0", measured_cost: [1, "#2.0"] }, [OTHER]: { capability: 0 } },
  ],
  ["score_breakdown", { [R]: { capability: 3, measured_cost: "x" }, [OTHER]: { capability: 0 } }],
  [
    "score_breakdown",
    { [R]: { capability: 3, measured_cost: [true] }, [OTHER]: { capability: 0 } },
  ],
  [
    "score_breakdown",
    { [R]: { capability: 3 }, [OTHER]: { capability: 1 }, extra: { capability: 1 } },
  ],
  ["escalation", true],
  ["run_id", "sel-1%"],
];
const mutated = (key: string, value: unknown): Row =>
  value === undefined ? without(RECEIPT, key) : { ...RECEIPT, [key]: value };

/** The rung or effective a binding names, and the assets and catalog its model resolves under. */
const RUNGS = [
  R,
  "openai:gpt-6-3-astra@low",
  OTHER,
  "openai/gpt-6-3-astra@high",
  "openai:x/gpt-6-3-astra@high",
  "openai:astra@high",
  "openai:unknown-model@high",
  "openai:gpt-6-3-astra@turbo",
  " openai : gpt-6-3-astra @ HIGH ",
  "OpenAI:local-only@max",
  "openai:routed-9@high",
  "plain",
];
const LOCAL =
  "models:\n  - {id: local-only, family: openai}\n  - {id: acme/routed-9, family: acme}\n";
const ASSETS = [
  "",
  "providers:\n  - id: openai\n",
  "providers:\n  - id: OPENAI\n  - id: anthropic\n",
  "providers: openai\n",
  "providers:\n  - openai\n",
  "providers:\n  openai: {}\n",
  "preferences:\n  selection:\n    receipt_ttl_hours: 48\n",
];
const TTLS = ["x", "", "true", "[1]", "{a: 1}", "'24'"];
const ttlAssets = (value: string) =>
  `preferences:\n  selection:\n    receipt_ttl_hours: ${value}\n`;

const pick = <T>(items: readonly T[]) => fc.constantFrom(...items);
const success = fc
  .record({
    rung: pick(RUNGS),
    effective: fc.option(pick(RUNGS), { nil: undefined }),
    assets: pick(ASSETS),
    overlay: fc.boolean(),
    catalog: fc.boolean(),
    ref: pick<[unknown, string | null]>([
      ["v1", "v1"],
      ["v1", " v1 "],
      ["feature-x", "feature/x"],
      [null, null],
      ["item", "-"],
    ]),
    range: fc.boolean(),
    noise: fc.boolean(),
  })
  .map(({ rung, effective, assets, overlay, catalog, ref, range, noise }): Op => {
    const span = range ? { base: "a".repeat(40), head: "b".repeat(40) } : {};
    const bound = {
      ...BOUND,
      rung,
      ref: ref[0],
      ...span,
      ...(effective === undefined ? {} : { effective }),
    };
    const files: Files = {
      "ledger.jsonl": ledger(...(noise ? ["not json", "[1]"] : []), RECEIPT, bound),
      "assets.yaml": assets,
    };
    if (overlay) files["catalog.local.yaml"] = LOCAL;
    if (catalog) files["cat.yaml"] = "models:\n  - {id: gpt-6-3-astra, family: openai}\n";
    const args: Args = {
      selection: SEL,
      now: NOW,
      ref: ref[1],
      ...(catalog ? { catalog: "@cat.yaml" } : {}),
    };
    return ["load", files, range ? { ...args, ...span } : args];
  });
// Each mutation once, bound, so one that keeps the receipt valid loads it rather than printing a
// retry.
const MUTATED = MUTATIONS.map((mutation): Op => [
  "load",
  { "ledger.jsonl": ledger(mutated(...mutation), BOUND) },
  { selection: SEL, now: NOW, ref: "v1" },
]);
const STALE = "2026-12-20T00:00:00+00:00";
const boundTo = (rung: string, files: Files): Op => [
  "load",
  { "ledger.jsonl": ledger(RECEIPT, { ...BOUND, rung }), ...files },
  { selection: SEL, now: NOW, ref: "v1" },
];
/** Answers Python gives with fixed text or a binding, which the port gives without deferring. */
const EXACT: Op[] = [
  ["load", { "ledger.jsonl": ledger(BOUND) }, { selection: SEL, now: NOW, ref: "v1" }],
  [
    "load",
    { "ledger.jsonl": ledger(RECEIPT, RECEIPT, BOUND) },
    { selection: SEL, now: NOW, ref: "v1" },
  ],
  [
    "load",
    { "ledger.jsonl": ledger(RECEIPT, mutated("ts", "x"), BOUND) },
    { selection: SEL, now: NOW },
  ],
  ["load", {}, { selection: SEL, now: NOW }],
  [
    "load",
    { "ledger.jsonl": ledger({ ...RECEIPT, run_id: "other" }, BOUND) },
    { selection: SEL, now: NOW },
  ],
  ["load", { "ledger.jsonl": ledger(RECEIPT, BOUND) }, { selection: "bad id", now: NOW }],
  ["load", { "ledger.jsonl": ledger(RECEIPT, BOUND) }, { selection: "x".repeat(201), now: NOW }],
  ["load", { "ledger.jsonl": ledger(RECEIPT, BOUND) }, { selection: "", now: NOW }],
  ["load", { "ledger.jsonl": ledger(RECEIPT, BOUND) }, { selection: null, now: NOW }],
  // Bound: a binding outlives the receipt's TTL; an escalation may score no capability, which a
  // truthy escalation may not; a range only the round names, or candidates repeated under one
  // score, are not the binding's; a rung is a provider:model@effort even where its candidates
  // agree.
  [
    "load",
    { "ledger.jsonl": ledger({ ...RECEIPT, ts: STALE }, BOUND) },
    { selection: SEL, now: NOW, ref: "v1" },
  ],
  [
    "load",
    {
      "ledger.jsonl": ledger(
        {
          ...RECEIPT,
          escalation: 1,
          score_breakdown: { [R]: { capability: null }, [OTHER]: { capability: 1 } },
        },
        BOUND,
      ),
    },
    { selection: SEL, now: NOW, ref: "v1" },
  ],
  [
    "load",
    {
      "ledger.jsonl": ledger(
        {
          ...RECEIPT,
          rung: "nope",
          candidates: ["nope"],
          score_breakdown: { nope: { capability: 1 } },
        },
        BOUND,
      ),
    },
    { selection: SEL, now: NOW, ref: "v1" },
  ],
  [
    "load",
    {
      "ledger.jsonl": ledger(
        {
          ...RECEIPT,
          escalation: true,
          score_breakdown: { [R]: { capability: null }, [OTHER]: {} },
        },
        BOUND,
      ),
    },
    { selection: SEL, now: NOW, ref: "v1" },
  ],
  [
    "load",
    {
      "ledger.jsonl": ledger(
        {
          ...RECEIPT,
          escalation: true,
          score_breakdown: { [R]: { capability: null }, [OTHER]: { capability: 1 } },
        },
        BOUND,
      ),
    },
    { selection: SEL, now: NOW, ref: "v1" },
  ],
  [
    "load",
    {
      "ledger.jsonl": ledger(
        { ...RECEIPT, candidates: [R, R], score_breakdown: { [R]: { capability: 3 } } },
        BOUND,
      ),
    },
    { selection: SEL, now: NOW, ref: "v1" },
  ],
  [
    "load",
    { "ledger.jsonl": ledger(RECEIPT, BOUND) },
    { selection: SEL, now: NOW, ref: "v1", base: "a".repeat(40), head: "b".repeat(40) },
  ],
  // A float zero `effective` is falsy, so the rung names the reviewer. A pool configured as a
  // mapping or a zero is none; a pool ID matches case-insensitively, and a local model resolves a
  // prefixed name once a pool is configured.
  [
    "load",
    { "ledger.jsonl": ledger(RECEIPT, { ...BOUND, effective: "#0.0" }) },
    { selection: SEL, now: NOW, ref: "v1" },
  ],
  boundTo(R, { "assets.yaml": "providers:\n  openai: {}\n" }),
  boundTo(R, { "assets.yaml": "providers: 0\n" }),
  boundTo("openai:x/gpt-6-3-astra@high", { "assets.yaml": "providers:\n  - id: OPENAI\n" }),
  boundTo("route:x/local-only@high", {
    "assets.yaml": "providers:\n  - id: openai\n    aliases: [route]\n",
    "catalog.local.yaml": LOCAL,
  }),
  boundTo("openai:x/local-only@high", {
    "assets.yaml": "providers:\n  - id: openai\n",
    "catalog.local.yaml": LOCAL,
  }),
  // Unbound: a receipt expires at its TTL, which defaults to 24 hours, or when dated after now, and
  // a select row without a worker run binds nothing.
  ...[
    "2026-12-22T12:00:00+00:00",
    "2026-12-22T07:00:00-05:00",
    "2026-12-22T17:30:00+05:30",
    "2026-12-24T00:00:00+00:00",
    "2026-12-23T08:00:00-05:00",
    "2026-12-22T00:00:00+00:00",
  ].map((ts): Op => [
    "load",
    { "ledger.jsonl": ledger({ ...RECEIPT, ts }) },
    { selection: SEL, now: NOW, ref: "v1" },
  ]),
  [
    "load",
    { "ledger.jsonl": ledger({ ...RECEIPT, ts: STALE }, without(BOUND, "worker_run")) },
    { selection: SEL, now: NOW, ref: "v1" },
  ],
  // Unbound: an invalid receipt is named before its age is read.
  ["load", { "ledger.jsonl": ledger(mutated("ts", null)) }, { selection: SEL, now: NOW }],
  ["load", { "ledger.jsonl": ledger(mutated("rung", "nope")) }, { selection: SEL, now: NOW }],
  [
    "load",
    { "ledger.jsonl": ledger({ ...mutated("risk", "x"), ts: STALE }) },
    { selection: SEL, now: NOW },
  ],
];
const stale = fc
  .record({
    ts: pick([
      "2026-12-20T00:00:00+00:00",
      "2026-12-24T00:00:00+00:00",
      "2026-12-22T12:00:00+00:00",
      "2026-12-21T13:00:00+01:00",
    ]),
    ttl: fc.option(pick(TTLS), { nil: undefined }),
  })
  .map(({ ts, ttl }): Op => [
    "load",
    {
      "ledger.jsonl": ledger({ ...RECEIPT, ts }),
      ...(ttl === undefined ? {} : { "assets.yaml": ttlAssets(ttl) }),
    },
    { selection: SEL, now: NOW, ref: "v1" },
  ]);
const KEYLESS = ["role", "ref", "repo", "rung"].map((key): Op => [
  "load",
  { "ledger.jsonl": ledger(RECEIPT, without(BOUND, key)) },
  { selection: SEL, now: NOW, ref: "v1" },
]);

void test("the receipt --selection names loads as Python's _load_selection loads it (A2a)", () => {
  const ops: Op[] = [
    ...sample(success, 250, 617),
    ...MUTATED,
    ...EXACT,
    ...KEYLESS,
    ...sample(stale, 60, 620),
  ];
  assert.ok(ops.length >= 400);
  const families = [
    "pass the run ID printed by select with --selection",
    "run orch.py ledger-check for missing or duplicate receipts",
    "run orch.py ledger-check to inspect the invalid receipt",
    "receipt expired or dated in the future",
    "set preferences.selection.receipt_ttl_hours to a positive integer",
    "KeyError",
    "w-1",
    "openai:gpt-6-3-astra@high",
    "OpenAI:local-only@max",
    "openai:x/gpt-6-3-astra@high",
  ];
  compare(ops, local, BODY, families);
});

void test("a refusal Python prints with fixed text, or a binding it loads, never defers (A2a)", () => {
  for (const op of [...MUTATED, ...EXACT, ...KEYLESS]) {
    let deferred = false;
    try {
      local.load(op[1], op[2]);
    } catch (error) {
      deferred = error instanceof Defer;
    }
    assert.ok(!deferred, JSON.stringify(op));
  }
});

void test("where Python prints a fresh select, a retry or a git range, the port defers first (A2a)", () => {
  const span = { base: "a".repeat(40), head: "b".repeat(40) };
  const ops: Op[] = [
    [
      "load",
      { "ledger.jsonl": ledger({ ...RECEIPT, role: "implementer" }, BOUND) },
      { selection: SEL, now: NOW, ref: "v1" },
    ],
    [
      "load",
      { "ledger.jsonl": ledger({ ...RECEIPT, role: "orchestrator", complexity: null }) },
      { selection: SEL, now: NOW },
    ],
    [
      "load",
      { "ledger.jsonl": ledger(RECEIPT, { ...BOUND, role: "implementer" }) },
      { selection: SEL, now: NOW, ref: "v1" },
    ],
    ["load", { "ledger.jsonl": ledger(RECEIPT) }, { selection: SEL, now: NOW, ref: "v1" }],
    [
      "load",
      { "ledger.jsonl": ledger(RECEIPT, BOUND) },
      { selection: SEL, now: NOW, ref: "v1", run_id: "w-9" },
    ],
    [
      "load",
      { "ledger.jsonl": ledger(RECEIPT, BOUND) },
      { selection: SEL, now: NOW, ref: "v1", reviewer: R },
    ],
    ["load", { "ledger.jsonl": ledger(RECEIPT, BOUND) }, { selection: SEL, now: NOW, ref: "v2" }],
    [
      "load",
      { "ledger.jsonl": ledger(RECEIPT, { ...BOUND, run_id: "sel%2D1" }) },
      { selection: SEL, now: NOW, ref: "v1" },
    ],
    [
      "load",
      { "ledger.jsonl": ledger({ ...RECEIPT, worker_run: "w-9" }) },
      { selection: SEL, now: NOW, ref: "v1" },
    ],
    [
      "load",
      { "ledger.jsonl": ledger(RECEIPT, without(BOUND, "worker_run")) },
      { selection: SEL, now: NOW, ref: "v1" },
    ],
    [
      "load",
      { "ledger.jsonl": ledger(RECEIPT, { ...BOUND, ...span }) },
      { selection: SEL, now: NOW, ref: "v1", base: span.base, head: "d".repeat(40) },
    ],
    [
      "load",
      { "ledger.jsonl": ledger(RECEIPT, { ...BOUND, ...span }) },
      { selection: SEL, now: NOW, ref: "v1" },
    ],
    [
      "load",
      { "ledger.jsonl": ledger(RECEIPT, { ...BOUND, ...span }) },
      { selection: SEL, now: NOW, ref: "v1", base: "c".repeat(40), head: span.head },
    ],
  ];
  const expected = python(BODY, ops);
  for (const [index, op] of ops.entries()) {
    const [rc, actions] = (expected[index] as [string, [number, string[]]])[1];
    assert.equal(rc, 1, JSON.stringify(op));
    const said = actions[0] ?? "";
    assert.ok(said.startsWith("save current") || said.startsWith("run orch.py"), said);
    assert.throws(() => local.load(op[1], op[2]), Defer, JSON.stringify(op));
  }
});

void test("a TTL the YAML reader reads as a number defers, as it reads 24 and 24.0 alike (A2a)", () => {
  const old = { "ledger.jsonl": ledger({ ...RECEIPT, ts: "2026-12-20T00:00:00+00:00" }) };
  const ops: Op[] = ["24", "24.0", "0", "100000"].map((ttl) => [
    "load",
    { ...old, "assets.yaml": ttlAssets(ttl) },
    { selection: SEL, now: NOW, ref: "v1" },
  ]);
  const said = python(BODY, ops).map((answer) => JSON.stringify(answer));
  assert.equal(new Set(said).size, 3, said.join("\n"));
  assert.notEqual(said[0], said[1]);
  for (const op of ops) assert.throws(() => local.load(op[1], op[2]), Defer, JSON.stringify(op));
});

void test("where the engine cannot read a receipt, binding or assets as Python does, it defers (A2a)", () => {
  const args = { selection: SEL, now: NOW, ref: "v1" };
  const at = (files: Files, extra: Args = {}): Op => ["load", files, { ...args, ...extra }];
  const receipt = (row: Row) => at({ "ledger.jsonl": ledger(row, BOUND) });
  const bound = (row: Row) => at({ "ledger.jsonl": ledger(RECEIPT, { ...BOUND, ...row }) });
  const assets = (text: string) =>
    at({ "ledger.jsonl": ledger(RECEIPT, BOUND), "assets.yaml": text });
  const ops: Op[] = [
    receipt({ ...RECEIPT, ts: 20261223 }),
    receipt({ ...RECEIPT, ts: "2026-W52-3T11:00:00+00:00" }),
    receipt({ ...RECEIPT, ts: "2026-12-23T11:00:00+00:00\u00a0" }),
    assets("harnesses:\n  x: {}\n"),
    at({ "ledger.jsonl": ledger(RECEIPT, BOUND), "assets.yaml/unread": "" }),
    assets("providers:\n  - id: \u00f1\n"),
    assets("providers: 5\n"),
    assets("providers: true\n"),
    bound({ worker_run: 5 }),
    bound({ effective: 5 }),
    at(
      {
        "ledger.jsonl": ledger(RECEIPT, { ...BOUND, rung: "openai:5@high" }),
        "cat.yaml": "models:\n  - {id: 5, family: openai}\n",
      },
      { catalog: "@cat.yaml" },
    ),
    at({ "ledger.jsonl/unread": "" }),
    assets("providers:\n  - id: openai\n    aliases: [x, X]\n"),
    at({ "ledger.jsonl": ledger(RECEIPT, BOUND) }, { catalog: "@missing.yaml" }),
  ];
  assert.equal(python(BODY, ops).length, ops.length);
  for (const op of ops) assert.throws(() => local.load(op[1], op[2]), Defer, JSON.stringify(op));
});

void test("without --selection nothing is read, and the identity router defers the lookup (A2a)", () => {
  const unread = () => assert.fail("nothing is read without --selection");
  const ports = {
    ap: "",
    ledger: "",
    assets: unread,
    now: unread,
    identity: unread,
    matchesRepo: unread,
  };
  assert.equal(loadSelection({ selection: "" }, ports), undefined);
  assert.equal(loadSelection({}, ports), undefined);
  // A receipt that loads without the router defers under it.
  const files = { "ledger.jsonl": ledger(RECEIPT, BOUND) };
  const args = { selection: SEL, now: NOW, ref: "v1" };
  assert.deepEqual(port(files, args), [null, "w-1", R]);
  assert.throws(() => port(files, args, true), Defer);
});
