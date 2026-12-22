// Differential tests for the landing preflight against the Python oracle in `preflight-oracle.process.test.ts`
// (cases L1.5-L1.15, P1-P10): one flip per condition, a random corpus, and the canonical target parser.
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import type { ForgeRange, Json, JsonObject } from "./entry.ts";
import { canon, root } from "./policy-oracle.process.test.ts";
import {
  BASE,
  local,
  python,
  RECEIPT_FILE,
  SAVED,
  sha,
  STATE,
  T,
  TARGET,
} from "./preflight-oracle.process.test.ts";
import type { AdmitCell, Cell, Op, TargetCell } from "./preflight-oracle.process.test.ts";

const pick = <T>(...values: T[]) => fc.constantFrom(...values);
/** `common` `weight` times in `weight + 1`, else one of `rare`. */
const often =
  (weight: number) =>
  <T>(common: T, ...rare: T[]) =>
    fc.oneof({ weight, arbitrary: fc.constant(common) }, { weight: 1, arbitrary: pick(...rare) });
const mostly = often(3);
const seldom = often(9);
const flag = (name: string, value: string | undefined) =>
  value === undefined ? [] : [name, value];

type Argv = {
  base?: string | undefined;
  head?: string | undefined;
  now?: string | undefined;
  risk?: string;
  plan?: boolean;
  source?: readonly string[];
};
const argv = (o: Argv): string[] => [
  "land-check",
  "--ref",
  "PR-1",
  "--risk",
  o.risk ?? "low",
  "--repo",
  root,
  ...flag("--base", o.base),
  ...flag("--head", o.head),
  ...flag("--now", o.now),
  ...(o.plan === true ? ["--plan"] : []),
  ...(o.source ?? []),
];

const NOW = "2026-12-21T10:00:00Z";
const forge = (target: string) => ["--forge-state", "s.json", "--target", target];
const FORGE = [...forge(T), "--write-receipt", "r.json"];
const GITHUB = ["--adapter", "github", "--target", T, "--write-receipt", "r.json"];
const ADAPTER = ["--adapter", "/opt/adapter", "--target", T];
const RECEIPT = [...ADAPTER, "--receipt", "~/r.json", "--operation", "queue"];
const MERGE_RECEIPT = ["--adapter", "github", "--target", T, "--receipt", "~/r.json"];
const ONE_CALL = ["--adapter", "github", "--target", T, "--operation", "merge"];
const ONCE = { on_cap: "final-review", post_cap_fix_review: "once" };

type Flip = readonly [Argv, Partial<Cell>];
const tgt = (o: Partial<TargetCell>): Partial<Cell> => ({ target: { ...TARGET, ...o } });
const postCap = (value: Json): JsonObject => ({
  preferences: { review: { post_cap_fix_review: value } },
});
const file = (value: Json): Partial<Cell> => ({ files: { [RECEIPT_FILE]: value } });
const POST_CAP =
  'set Review-options.post_cap_fix_review to "never" or "once" on the target and retry';
const STALE = "cannot verify --base as an ancestor of the fetched tip; run git fetch origin main";

/** An admitted cell and one flip per condition of L1.5-L1.15 and P1-P10. */
const FLIPS: Flip[] = [
  [{}, {}],
  [{ base: sha("b") }, {}],
  [{ source: FORGE }, {}],
  [{ source: GITHUB }, {}],
  [{ source: [...MERGE_RECEIPT, "--operation", "merge"] }, { reconcile: "reconciled" }],
  [{ source: [...MERGE_RECEIPT, "--operation", "merge"] }, {}],
  [{ source: [...MERGE_RECEIPT, "--operation", "queue"] }, { reconcile: "reconciled" }],
  [{ source: [...forge(T), "--receipt", "~/r.json", "--operation", "merge"] }, {}],
  [{ source: [...forge("github.com/O/R#12"), "--write-receipt", "r.json"] }, {}],
  [{ source: [...forge("gitlab.example/G/R#3"), "--write-receipt", "r.json"] }, {}],
  [{ source: [...forge("x#1a"), "--write-receipt", "r.json"] }, {}],
  [{ source: [...forge("x#12"), "--write-receipt", "r.json"] }, {}],
  [{ source: [...forge("x#"), "--write-receipt", "r.json"] }, {}],
  [{ source: [...forge("noitem"), "--write-receipt", "r.json"] }, {}],
  [{ source: [...forge("x#012"), "--write-receipt", "r.json"] }, {}],
  [{ source: [...forge("x#\u0661"), "--write-receipt", "r.json"] }, {}],
  [{ source: [...forge("GitLab.Example/G/R#3"), "--write-receipt", "r.json"] }, {}],
  [{ source: ["--target", T, "--operation", "merge"] }, {}],
  [{ source: ["--target", "github.com/O/R#12", "--operation", "merge"] }, {}],
  [{ source: ["--adapter", "github", "--operation", "merge"] }, {}],
  [{ source: ONE_CALL }, {}],
  [{ source: [...MERGE_RECEIPT.slice(0, 4), "--receipt", "", "--operation", "merge"] }, {}],
  [{ source: forge(T) }, {}],
  [{ source: ["--target", T, "--write-receipt", "r.json"] }, {}],
  [{ source: [...ADAPTER, "--receipt", "~/r.json"] }, {}],
  [{ source: [...ADAPTER, "--write-receipt", "r.json", "--operation", "queue"] }, {}],
  [{ source: ["--adapter", "/opt/adapter", "--target", "", "--write-receipt", "r.json"] }, {}],
  [{ source: ["--merge-method", "squash"] }, {}],
  [{ source: [...ADAPTER, "--write-receipt", "r.json"] }, {}],
  [{ source: [...ADAPTER, "--write-receipt", "r.json"] }, { links: { "/opt/adapter": root } }],
  [
    { source: [...ADAPTER, "--write-receipt", "r.json"] },
    { links: { "/opt/adapter": `${root}/tools/adapter` } },
  ],
  [{ source: ["--adapter", "~/bin/adapter", "--target", T, "--write-receipt", "r.json"] }, {}],
  [{ source: ["--adapter", `${root}/x`, "--target", T, "--write-receipt", "r.json"] }, {}],
  [{ source: ["--adapter", "./adapter", "--target", T, "--write-receipt", "r.json"] }, {}],
  [
    { source: [...ADAPTER, "--write-receipt", "r.json"] },
    { links: { [root]: "/real/repo", "/opt/adapter": "/real/repo/bin/adapter" } },
  ],
  [{ source: [...FORGE, "--merge-method", "squash"] }, {}],
  [{ source: [...GITHUB, "--merge-method", "rebase"] }, {}],
  [{ source: FORGE, now: NOW }, {}],
  [{ source: FORGE, now: "" }, {}],
  [{ now: NOW }, {}],
  [{ source: RECEIPT }, {}],
  [{ source: RECEIPT }, { files: {} }],
  [{ source: RECEIPT }, file("<invalid>")],
  [{ source: RECEIPT }, file({ version: true, decision: "land" })],
  [{ source: RECEIPT }, file({ version: 2, decision: "land" })],
  [{ source: RECEIPT }, file({ version: 1, decision: "queued" })],
  [{ source: RECEIPT }, file({ version: 1, decision: "x" })],
  [{ source: RECEIPT }, file({ decision: "land" })],
  [{ source: RECEIPT }, file([1])],
  [{ source: FORGE }, { read: "use the same canonical forge item for --ref and --target" }],
  [{ source: FORGE }, { read: "make the forge adapter return a canonical repo" }],
  [{ source: FORGE }, { read: "PR head or target changed while reading the live range" }],
  [{ source: FORGE }, { read: "<timeout>" }],
  [{ source: FORGE, base: sha("d") }, {}],
  [{ source: FORGE, base: sha("B") }, {}],
  [{ source: FORGE, head: sha("a") }, {}],
  [{ source: FORGE, head: sha("f") }, {}],
  [{}, tgt({ timed_out: true })],
  [{}, tgt({ skill: "update the skill", warnings: ["w1"] })],
  [
    {},
    {
      ...tgt({ tip: null, warnings: ["w1"] }),
      compat: { warnings: ["c1"], hold: "requires Skill-version >=99" },
    },
  ],
  [{}, { ...tgt({ tip: null, warnings: ["w1"] }), compat: { warnings: ["c1"], hold: null } }],
  [{}, { ...tgt({ skill: "" }), compat: { warnings: ["c1"], hold: "h" } }],
  [{}, { ...tgt({ skill: "", tip: null }), compat: { warnings: [], hold: "h" } }],
  [{}, { view: postCap("always") }],
  [{}, { view: postCap(null) }],
  [{}, { view: postCap(true) }],
  [{}, { view: postCap("once") }],
  [{}, tgt({ error: POST_CAP, warnings: [POST_CAP] })],
  [{}, tgt({ fresh: false })],
  [{}, tgt({ range: "--base x is not a commit in this checkout" })],
  [{}, tgt({ error: "repair Review-options in repo policy" })],
  [{}, { options: ONCE }],
  [{ head: sha("a") }, { options: ONCE }],
  [{ head: sha("a") }, { options: ONCE, ...tgt({ kind: "head" }) }],
  [{ head: "" }, { options: ONCE }],
  [{ source: FORGE }, { options: ONCE }],
  [{}, { options: { on_cap: "ask", post_cap_fix_review: "once" } }],
  [{}, tgt({ base: null })],
  [{ base: sha("b") }, tgt({ base: null })],
  [{}, tgt({ base: null, tip: null })],
  [{}, { admit: { hold: "hold landing; target origin/main is not fetched; run git fetch" } }],
  [{}, { admit: { print: ["target stale: run git fetch origin main"], raise: STALE } }],
  [{}, { admit: { raise: "pass a git checkout with --repo-dir" } }],
  [{}, { admit: { print: ["alternative: rerun"], hold: "hold landing; head already in target" } }],
  [{}, tgt({ warnings: ["w1", "w2"] })],
  [{ risk: "medium" }, tgt({ error: "repair High risk in repo policy", warnings: ["w1"] })],
  [{ source: FORGE }, { identity: {} }],
  [{}, { identity: "repo policy is not valid UTF-8" }],
  [{}, { identity: "<timeout>" }],
  [{ base: sha("b") }, { identity: { "Repo-name": "repo-b" } }],
];

const boundaries = (): Op[] =>
  FLIPS.map(([options, cell]): Op => ["inputs", argv(options), { ...BASE, ...cell }]);

const SOURCES: readonly (readonly string[])[] = [
  [],
  [],
  [],
  FORGE,
  GITHUB,
  RECEIPT,
  ONE_CALL,
  [...MERGE_RECEIPT, "--operation", "merge"],
  [...ADAPTER, "--write-receipt", "r.json"],
  ["--target", T, "--operation", "merge"],
  ["--adapter", "github", "--operation", "merge"],
  [...forge("github.com/O/R#12"), "--write-receipt", "r.json"],
  [...forge("x#1a"), "--write-receipt", "r.json"],
  [...FORGE, "--merge-method", "squash"],
  forge(T),
];

const targetArb = fc.record({
  tip: seldom<string | null>(sha("c"), null),
  base: seldom<string | null>(sha("b"), null),
  fresh: seldom(true, false),
  error: seldom("", "repair High risk in repo policy", POST_CAP),
  warnings: mostly<readonly string[]>([], ["w1"], ["w1", "w2"]),
  kind: mostly("", "head", "moved"),
  skill: seldom<string | null>(null, "", "update the skill"),
  range: seldom("", "--base x is not a commit in this checkout"),
  timed_out: seldom(false, true),
});
const cellArb: fc.Arbitrary<Op> = fc
  .record({
    options: fc.record({
      base: mostly<string | undefined>(undefined, sha("b"), sha("d")),
      head: mostly<string | undefined>(undefined, sha("a"), "", sha("f")),
      now: seldom<string | undefined>(undefined, NOW),
      risk: pick("low", "high"),
      plan: fc.boolean(),
      source: pick(...SOURCES),
    }),
    reconcile: seldom<string | null>(null, "reconciled"),
    read: seldom<ForgeRange | string>(
      STATE,
      "<timeout>",
      "use the same canonical forge item for --ref and --target",
      "PR head or target changed while reading the live range",
    ),
    file: seldom<Json>(SAVED, { version: 2, decision: "land" }, "<invalid>", {
      version: 1,
      decision: "queued",
    }),
    links: seldom<Record<string, string>>({}, { "/opt/adapter": root }),
    target: targetArb,
    compat: mostly<Cell["compat"]>(
      { warnings: [], hold: null },
      { warnings: ["c1"], hold: null },
      { warnings: ["c1"], hold: "requires Skill-version >=99" },
    ),
    postCap: seldom<Json | undefined>(undefined, "once", "always", null),
    review: mostly<JsonObject>(BASE.options, ONCE, { on_cap: "ask", post_cap_fix_review: "once" }),
    admit: seldom<AdmitCell>(
      null,
      { hold: "hold landing; target origin/main is not fetched" },
      { print: ["target stale: run x"], raise: STALE },
    ),
    identity: seldom<JsonObject | string>(
      { "Repo-name": "repo-a" },
      {},
      "<timeout>",
      "repo policy is not valid UTF-8",
    ),
  })
  .map((c): Op => {
    const cell: Cell = {
      ...BASE,
      view: c.postCap === undefined ? {} : postCap(c.postCap),
      reconcile: c.reconcile,
      read: c.read,
      links: c.links,
      files: { [RECEIPT_FILE]: c.file },
      target: { ...TARGET, ...c.target },
      compat: c.compat,
      options: c.review,
      admit: c.admit,
      identity: c.identity,
    };
    return ["inputs", argv(c.options), cell];
  });

const TARGETS = [
  "github.com/O/R#12",
  "GitHub.COM/o/r#1",
  "\u212Aexample.com/o/r#1",
  "é.example/o/r#1",
  "a.b/é/y#1",
  "a.b/x/y#\u0661",
  "a.b:65535/x/y#1",
  "a.b:65536/x/y#1",
  "a.b:0/x/y#1",
  "a.b:01/x/y#1",
  "a.b:/x/y#1",
  "localhost/a/b#1",
  "localhost:8080/a/b#2",
  "host/a/b#1",
  "a..b/x/y#1",
  "a-.b/x/y#1",
  "-a.b/x/y#1",
  "a.b/x#1",
  "a.b/x/y.git#1",
  "github.com/X/Y.GIT#1",
  "a.b/x/./y#1",
  "a.b/x/../y#1",
  "a.b/x//y#1",
  "a.b/x/y#0",
  "a.b/x/y#01",
  "a.b/x/y#1#2",
  "a.b/x/y",
  "",
  "a b.c/x/y#1",
  "a.b/x/y#1\n",
  "a.b/x/y#1\u0085",
  "user@a.b/x/y#1",
  "https://a.b/x/y#1",
  "A.B:443/X/Y#9",
  "gitlab.example:443/G/R#3",
  "a.b/~x/y#1",
  "12",
  "a.b#1",
  "éx#1",
];
const targetText = fc.string({
  unit: pick("a", "Z", "0", "1", ".", "-", ":", "/", "#", "@", "_", "~", " ", "é"),
  maxLength: 14,
});

const unusual = (text: string) =>
  Array.from(text).some((char) => (char.codePointAt(0) ?? 0) > 0x7f);

void test("the landing preflight matches the Python oracle on a fresh corpus", () => {
  const ops: Op[] = [
    ...boundaries(),
    ...fc.sample(cellArb, { numRuns: 2500, seed: 617_60 }),
    ...TARGETS.map((text): Op => ["target", text]),
    ...fc.sample(targetText, { numRuns: 500, seed: 617_61 }).map((text): Op => ["target", text]),
    ["target", null],
  ].map((op) => JSON.parse(JSON.stringify(op)) as Op);
  const expected = python(ops);
  let deferred = 0;
  for (const [index, op] of ops.entries()) {
    const want = expected[index];
    const actual = local(op, want);
    if (canon(actual) === '["defer"]') {
      deferred++;
      assert.ok(unusual(JSON.stringify(op)), JSON.stringify(op));
      continue;
    }
    const crash = Array.isArray(want) && want[0] === "crash";
    assert.equal(canon(actual), canon(crash ? ["crash"] : want), JSON.stringify(op));
  }
  assert.ok(deferred < ops.length * 0.05, `${deferred} of ${ops.length} deferred`);
  const oracle = JSON.stringify(expected);
  assert.ok(!oracle.includes('["crash",'), "the oracle crashed");
  const refused = oracle.split('"argv-error"').length - 1;
  assert.ok(refused < ops.length * 0.05, `${refused} of ${ops.length} argv refused`);
  const inputs = oracle.split('["inputs",').length - 1;
  assert.ok(inputs > 300, `${inputs} admitted cells`);
  for (const marker of [
    '"receipt-or-forge"',
    '["receipt",{"version":1,"decision":"queued"}]',
    '"adapter":"/home/oracle/bin/adapter"',
    '"target":"github.com/o/r#12"',
    '"risk":"high"',
    '["options","cap"]',
    '["options","target"]',
    '["compat",true]',
    '"missing":true',
    '["gitlab.example:443","gitlab.example:443/G/R#3"]',
  ])
    assert.ok(oracle.includes(marker), marker);
  for (const text of [
    "unsupported nonnumeric target; pass a canonical HOST/REPO#NUMBER with --target",
    "one-call landing needs a live adapter and a canonical --target",
    "pass --target and --adapter or --forge-state with --write-receipt",
    "use a live --adapter for --receipt and --operation",
    "run a trusted executable adapter outside the candidate checkout",
    "use --merge-method with the github adapter",
    "use the adapter's live range and current time for landing",
    "restore a readable landing receipt or rerun land-check --write-receipt",
    "supply an approved receipt from land-check --write-receipt",
    "live review range is",
    "hold landing; wait-checks budget expired",
    "hold landing; requires Skill-version >=99",
    "warning: c1",
    "action: set preferences.review.post_cap_fix_review to never or once",
    `action: ${POST_CAP}`,
    '--head "$PR_HEAD" with the current PR SHA',
    "pass --base and a checkout containing the head and a unique merge base",
    "hold landing; repo policy is not valid UTF-8",
    "target stale: run",
    "--write-receipt /b5-oracle/gate.json.landing-",
  ])
    assert.ok(oracle.includes(JSON.stringify(text).slice(1, -1)), text);
});

void test("receipts the reader cannot read as Python does defer, never hold or pass (#1574 r1)", () => {
  const receipt = (path: string) =>
    argv({ source: [...ADAPTER, "--receipt", path, "--operation", "queue"] });
  const raw = (text: string): Cell => ({ ...BASE, ...file({ $json: text }) });
  const ops: Op[] = [
    [
      "inputs",
      receipt("~automation/r.json"),
      { ...BASE, files: { "/home/automation/r.json": SAVED } },
    ],
    ["inputs", receipt("~/r.json"), raw('{"version":1.0,"decision":"land"}')],
    ["inputs", receipt("~/r.json"), raw('{"version":1e0,"decision":"land"}')],
    ["inputs", receipt("~/r.json"), raw('{"version":1,"decision":"land"}')],
  ];
  const expected = python(ops);
  const oracle = expected.map((want) => JSON.stringify(want));
  assert.ok(
    (oracle[0] ?? "").includes('["inputs",'),
    `Python expands ~automation and reads on: ${oracle[0]}`,
  );
  for (const at of [1, 2])
    assert.ok(
      (oracle[at] ?? "").includes("supply an approved receipt"),
      `Python refuses a float: ${oracle[at]}`,
    );
  for (const at of [0, 1, 2])
    assert.deepEqual(local(ops[at] as Op, expected[at]), ["defer"], oracle[at]);
  assert.equal(canon(local(ops[3] as Op, expected[3])), canon(expected[3]));
});

void test("receipt text JSON.parse reads unlike Python defers; text Python cannot read holds alike", () => {
  const receipt = argv({ source: [...ADAPTER, "--receipt", "~/r.json", "--operation", "queue"] });
  const text = (body: string): Op => ["inputs", receipt, { ...BASE, ...file({ $json: body }) }];
  const deep = `${"[".repeat(300)}${"]".repeat(300)}`;
  const differ: Op[] = [
    text('{"version":1,"decision":"land","n":NaN}'),
    text('{"version":1,"decision":"land","n":-Infinity}'),
    text('{"version":2,"version":1,"decision":"land"}'),
    text('{"version":1,"decision":"land","n":123456789012345678901}'),
    text(`{"version":1,"decision":"land","n":${deep}}`),
  ];
  const unreadable: Op[] = [
    text('\ufeff{"version":1,"decision":"land"}'),
    [
      "inputs",
      receipt,
      { ...BASE, ...file({ $bytes: "7b2276657273696f6e223a312c226e223a22ff227d" }) },
    ],
  ];
  const expected = python([...differ, ...unreadable]);
  for (const [at, op] of differ.entries()) {
    const want = JSON.stringify(expected[at]);
    assert.ok(want.includes('["inputs",'), `Python reads it and goes on: ${want}`);
    assert.deepEqual(local(op, expected[at]), ["defer"], want);
  }
  for (const [at, op] of unreadable.entries()) {
    const want = expected[differ.length + at];
    assert.ok(
      JSON.stringify(want).includes("restore a readable landing receipt"),
      JSON.stringify(want),
    );
    assert.equal(canon(local(op, want)), canon(want));
  }
  // Python catches only (OSError, ValueError): any other reader error goes through.
  const runtime: Op = ["inputs", receipt, { ...BASE, ...file("<runtime>") }];
  assert.deepEqual(python([runtime])[0], ["crash", "RuntimeError"]);
});
