// The landing preflight cell by cell (cases L1.5-L1.15, P1-P10); `preflight.process.test.ts` compares
// the same decisions with the Python oracle.
import assert from "node:assert/strict";
import { test } from "node:test";

import { correctionEnabled } from "../review/outcome.ts";
import { Defer } from "../review/report-text.ts";
import {
  admissionPath,
  capTargetOptions,
  HOLD,
  normalizeCanonicalTarget,
  receiptPreflight,
} from "./entry.ts";
import type { LandArgs, LandingStop, Target } from "./entry.ts";
import { root } from "./policy-oracle.process.test.ts";
import {
  BASE,
  GATE,
  RECEIPT_FILE,
  runPreflight,
  sha,
  STATE,
  T,
  TARGET,
  toYaml,
} from "./preflight-oracle.process.test.ts";
import type { Cell, TargetCell } from "./preflight-oracle.process.test.ts";

const ns = (fields: Record<string, unknown> = {}): LandArgs => ({
  ref: "PR-1",
  risk: "low",
  repo: root,
  base: null,
  head: null,
  target: null,
  adapter: null,
  forge_state: null,
  write_receipt: null,
  receipt: null,
  operation: null,
  merge_method: null,
  now: null,
  plan: false,
  ...fields,
});
const FORGE = { forge_state: "s.json", target: T, write_receipt: "r.json" };
const ADAPTER = { adapter: "/opt/adapter", target: T, receipt: "~/r.json", operation: "queue" };
const tgt = (fields: Partial<TargetCell>): Partial<Cell> => ({ target: { ...TARGET, ...fields } });

function run(fields: Record<string, unknown>, cell: Partial<Cell> = {}) {
  return runPreflight(ns(fields), { ...BASE, ...cell });
}
function held(fields: Record<string, unknown>, cell: Partial<Cell> = {}) {
  const { result, lines, calls } = run(fields, cell);
  assert.ok("rc" in result, JSON.stringify(result));
  return { stop: result, lines, calls };
}
function admitted(fields: Record<string, unknown>, cell: Partial<Cell> = {}) {
  const { result, lines, calls } = run(fields, cell);
  assert.ok(!("rc" in result), JSON.stringify(result));
  return { inputs: result, lines, calls };
}
const shape = (stop: LandingStop) => [stop.rc, stop.lastReason, stop.recorded, stop.action];
const preflight = (text: string, recorded = true) => [
  3,
  "preflight",
  recorded ? "preflight" : null,
  HOLD + text,
];

void test("P1-P2 normalize a github.com target and refuse a nonnumeric item", () => {
  const github = admitted({ ...FORGE, target: "github.com/O/R#12" });
  assert.equal(github.inputs.a["target"], "github.com/o/r#12");
  assert.equal(github.inputs.replay["target"], "github.com/O/R#12");
  const other = admitted({ ...FORGE, target: "gitlab.example/G/R#3" });
  assert.equal(other.inputs.a["target"], "gitlab.example/G/R#3");
  for (const target of ["x#1a", "x#"])
    assert.deepEqual(
      shape(held({ ...FORGE, target }).stop),
      preflight(
        "unsupported nonnumeric target; pass a canonical HOST/REPO#NUMBER with --target",
        false,
      ),
    );
  for (const target of ["x#12", "x#012", "noitem"]) admitted({ ...FORGE, target });
  assert.equal(
    admitted({ ...FORGE, target: "GitLab.Example/G/R#3" }).inputs.a["target"],
    "GitLab.Example/G/R#3",
  );
  assert.throws(() => run({ ...FORGE, target: "x#\u0661" }), Defer);
});

void test("P3 a one-call landing needs a live adapter and a target", () => {
  const message = "one-call landing needs a live adapter and a canonical --target";
  const raw = ns({ target: "github.com/O/R#12", operation: "merge" });
  const { result } = runPreflight(raw, BASE);
  assert.ok("rc" in result);
  assert.deepEqual(shape(result), preflight(message));
  const normalized = { ...raw, target: "github.com/o/r#12" };
  assert.equal(result.recovery, receiptPreflight(normalized, GATE, [], raw));
  assert.ok(result.recovery.includes(admissionPath(raw, GATE).slice(0, -".json".length)));
  assert.ok(result.recovery.includes("--ref 'github.com/o/r#12'"));
  const missing = held({ adapter: "github", operation: "merge" });
  assert.deepEqual(shape(missing.stop), preflight(message));
  assert.equal(missing.stop.recovery, BASE.missing);
  admitted({ adapter: "github", target: T, operation: "merge" });
  const blank = admitted({ adapter: "github", target: T, receipt: "", operation: "merge" });
  assert.equal(blank.inputs.saved, null);
});

void test("P4-P8 refuse the source, receipt and adapter flags in Python's order", () => {
  const pairing =
    "pass --target and --adapter or --forge-state with --write-receipt, or use --adapter with --receipt and --operation";
  const cases: [Record<string, unknown>, string][] = [
    [{ forge_state: "s.json", target: T }, pairing],
    [{ target: T, write_receipt: "r.json" }, pairing],
    [{ adapter: "/opt/adapter", target: T, receipt: "~/r.json" }, pairing],
    [{ adapter: "/opt/adapter", target: T, write_receipt: "r.json", operation: "queue" }, pairing],
    [{ adapter: "/opt/adapter", target: "", write_receipt: "r.json" }, pairing],
    [{ merge_method: "squash" }, pairing],
    [
      { forge_state: "s.json", target: T, receipt: "r.json", operation: "merge" },
      "use a live --adapter for --receipt and --operation",
    ],
    [{ ...FORGE, merge_method: "squash" }, "use --merge-method with the github adapter"],
    [
      { ...FORGE, now: "2026-12-21T10:00:00Z" },
      "use the adapter's live range and current time for landing",
    ],
    [{ ...FORGE, now: "" }, "use the adapter's live range and current time for landing"],
  ];
  for (const [fields, message] of cases)
    assert.deepEqual(shape(held(fields).stop), preflight(message), JSON.stringify(fields));
  const inside = "run a trusted executable adapter outside the candidate checkout";
  const adapter = { adapter: "/opt/adapter", target: T, write_receipt: "r.json" };
  for (const link of [root, `${root}/tools/adapter`])
    assert.deepEqual(
      shape(held(adapter, { links: { "/opt/adapter": link } }).stop),
      preflight(inside),
    );
  assert.deepEqual(shape(held({ ...adapter, adapter: `${root}/x` }).stop), preflight(inside));
  const moved = { [root]: "/real/repo", "/opt/adapter": "/real/repo/bin/adapter" };
  assert.deepEqual(shape(held(adapter, { links: moved }).stop), preflight(inside));
  const relative = admitted({ ...adapter, adapter: "./adapter" });
  assert.equal(relative.inputs.a["adapter"], "/b5-oracle/cwd/./adapter");
  const home = admitted({ ...adapter, adapter: "~/bin/adapter" });
  assert.equal(home.inputs.a["adapter"], "/home/oracle/bin/adapter");
  assert.deepEqual(home.calls[0], ["read", T, "/home/oracle/bin/adapter", false]);
  admitted({ adapter: "github", target: T, write_receipt: "r.json", merge_method: "rebase" });
  admitted({ now: "2026-12-21T10:00:00Z" });
});

void test("P9 reads the receipt and refuses an unapproved one", () => {
  const unreadable = "restore a readable landing receipt or rerun land-check --write-receipt";
  const unapproved = "supply an approved receipt from land-check --write-receipt";
  assert.deepEqual(shape(held(ADAPTER, { files: {} }).stop), preflight(unreadable));
  const file = (value: unknown): Partial<Cell> => ({ files: { [RECEIPT_FILE]: value as never } });
  assert.deepEqual(shape(held(ADAPTER, file("<invalid>")).stop), preflight(unreadable));
  assert.throws(() => run(ADAPTER, file("<bug>")), TypeError);
  // Python catches only (OSError, ValueError): any other reader error goes through.
  assert.throws(() => run(ADAPTER, file("<runtime>")), { name: "RuntimeError" });
  for (const value of [
    { version: true, decision: "land" },
    { version: 2, decision: "land" },
    { version: "1", decision: "land" },
    { version: 1, decision: "x" },
    { decision: "land" },
    [1],
    "land",
  ])
    assert.deepEqual(shape(held(ADAPTER, file(value)).stop), preflight(unapproved));
  const queued = admitted(ADAPTER, file({ version: 1, decision: "queued" }));
  assert.deepEqual(queued.inputs.saved, { version: 1, decision: "queued" });
  assert.deepEqual(queued.calls[1], ["receipt", { version: 1, decision: "queued" }]);
});

void test("P10 and L1.6-L1.8 turn the range read's errors into holds", () => {
  for (const text of [
    "use the same canonical forge item for --ref and --target",
    "make the forge adapter return a canonical repo",
  ])
    assert.deepEqual(shape(held(FORGE, { read: text }).stop), preflight(text, false));
  const changed = "PR head or target changed while reading the live range";
  assert.deepEqual(shape(held(FORGE, { read: changed }).stop), preflight(changed));
  const timeout = [3, "checks-pending", "checks-pending", HOLD + "wait-checks budget expired"];
  assert.deepEqual(shape(held(FORGE, { read: "<timeout>" }).stop), timeout);
  assert.deepEqual(shape(held({}, tgt({ timed_out: true })).stop), timeout);
  assert.deepEqual(shape(held({}, { identity: "<timeout>" }).stop), timeout);
  const live = held({ ...FORGE, base: sha("d") }).stop.action ?? "";
  assert.ok(live.startsWith(`${HOLD}live review range is ${sha("b")}..${sha("a")}; rerun with `));
});

void test("L1.5 reconciles a merged GitHub receipt before the preflight", () => {
  const merge = { adapter: "github", target: T, receipt: "~/r.json", operation: "merge" };
  const reconciled = held(merge, { reconcile: "reconciled" });
  assert.deepEqual(shape(reconciled.stop), [
    3,
    "receipt-or-forge",
    "receipt-or-forge",
    "reconciled",
  ]);
  assert.deepEqual(reconciled.calls, [["reconcile"]]);
  assert.deepEqual(admitted(merge).calls[0], ["reconcile"]);
  const queue = admitted({ ...merge, operation: "queue" }, { reconcile: "reconciled" });
  assert.notDeepEqual(queue.calls[0], ["reconcile"]);
});

void test("L1.9-L1.9b hold on the skill version, reading the checkout only without a tip", () => {
  const skill = held({}, tgt({ skill: "update the skill", warnings: ["w1"] }));
  assert.deepEqual(shape(skill.stop), [3, "skill-version", null, HOLD + "update the skill"]);
  assert.deepEqual(skill.lines, ["warning: w1"]);
  const compat = { warnings: ["c1"], hold: "requires Skill-version >=99" };
  const checkout = held({}, { ...tgt({ tip: null, warnings: ["w1"] }), compat });
  assert.deepEqual(checkout.lines, ["warning: c1", "warning: w1"]);
  assert.equal(checkout.stop.action, HOLD + "requires Skill-version >=99");
  const quiet = admitted(
    {},
    { ...tgt({ tip: null, warnings: ["w1"] }), compat: { ...compat, hold: null } },
  );
  assert.deepEqual(quiet.lines, ["warning: c1", "warning: w1"]);
  const tipped = admitted({}, { ...tgt({ skill: "" }), compat });
  assert.ok(!tipped.calls.some((call) => JSON.stringify(call) === '["compat",true]'));
});

void test("L1.10-L1.10b take the post-cap setting from the preference or the target", () => {
  const preference = "set preferences.review.post_cap_fix_review to never or once";
  for (const value of ["always", null, true]) {
    const view = { preferences: { review: { post_cap_fix_review: value } } };
    assert.deepEqual(shape(held({}, { view }).stop), [3, "review-cap", "review-cap", preference]);
  }
  const error =
    'set Review-options.post_cap_fix_review to "never" or "once" on the target and retry';
  assert.deepEqual(shape(held({}, tgt({ error })).stop), [3, "review-cap", "review-cap", error]);
  const marks = (cell: Partial<Cell>) =>
    admitted({}, cell).calls.filter((call) => (call as unknown[])[0] === "options");
  assert.deepEqual(marks({}), [["options", "target"]]);
  for (const fields of [{ fresh: false }, { range: "x" }, { error: "repair X in repo policy" }])
    assert.deepEqual(marks(tgt(fields)), [["options", "cap"]]);
  const target: Target = { ...admitted({}).inputs.target, error: "" };
  const view = toYaml({ preferences: { review: { post_cap_fix_review: "once" } } });
  assert.deepEqual(
    capTargetOptions(view as never, target, (policy) => policy),
    { Mark: "target" },
  );
});

void test("L1.11 asks for the PR head when the correction review is on", () => {
  const once = { options: { on_cap: "final-review", post_cap_fix_review: "once" } };
  const correction = held({}, once).stop;
  assert.equal(correction.recorded, null);
  assert.equal(correction.lastReason, "review-cap");
  assert.equal(
    correction.action,
    `${HOLD}run orch.py land-check --repo ${root} --ref PR-1 --risk low --head "$PR_HEAD" with the current PR SHA`,
  );
  assert.equal(held({ head: "" }, once).stop.lastReason, "review-cap");
  admitted({ head: sha("a") }, once);
  assert.equal(
    held({ head: sha("a") }, { ...once, ...tgt({ kind: "head" }) }).stop.lastReason,
    "review-cap",
  );
  admitted(FORGE, once);
  assert.ok(!correctionEnabled({ on_cap: "ask", post_cap_fix_review: "once" }));
  assert.ok(!correctionEnabled({ on_cap: "final-review", post_cap_fix_review: "never" }));
});

void test("P9 defers on a receipt the reader cannot read as Python does (#1574 r1)", () => {
  const saved = { version: 1, decision: "land" };
  const named = { files: { "/home/automation/r.json": saved } };
  assert.throws(() => run({ ...ADAPTER, receipt: "~automation/r.json" }, named), Defer);
  const raw = (text: string): Partial<Cell> => ({ files: { [RECEIPT_FILE]: { $json: text } } });
  for (const text of ['{"version":1.0,"decision":"land"}', '{"version":1e0,"decision":"land"}'])
    assert.throws(() => run(ADAPTER, raw(text)), Defer, text);
  const exact = admitted(ADAPTER, raw('{"version":1,"decision":"queued"}'));
  assert.deepEqual(exact.inputs.saved, { version: 1, decision: "queued" });
  for (const text of [
    '{"version":1,"decision":"land","n":NaN}',
    '{"version":2,"version":1,"decision":"land"}',
    '{"version":1,"decision":"land","n":123456789012345678901}',
  ])
    assert.throws(() => run(ADAPTER, raw(text)), Defer, text);
  const unreadable = "restore a readable landing receipt or rerun land-check --write-receipt";
  const bom = held(ADAPTER, raw('\ufeff{"version":1,"decision":"land"}'));
  assert.deepEqual(shape(bom.stop), preflight(unreadable));
});

void test("L1.12-L1.13a need an inferred base, then pass the target's admission", () => {
  const base = "pass --base and a checkout containing the head and a unique merge base";
  assert.deepEqual(shape(held({}, tgt({ base: null })).stop), preflight(base));
  admitted({ base: sha("b") }, tgt({ base: null }));
  admitted({}, tgt({ base: null, tip: null }));
  const unknown = "hold landing; target origin/main is not fetched";
  const hold = held({}, { admit: { print: ["alternative: x"], hold: unknown } });
  assert.deepEqual(shape(hold.stop), [3, "target-tip-unknown", "target-tip-unknown", unknown]);
  assert.deepEqual(hold.lines, ["alternative: x"]);
  const stale = "cannot verify --base as an ancestor of the fetched tip; run x";
  assert.deepEqual(shape(held({}, { admit: { raise: stale } }).stop), preflight(stale));
  assert.deepEqual(admitted({}, tgt({ warnings: ["w1", "w2"] })).lines, [
    "warning: w1",
    "warning: w2",
  ]);
});

void test("L1.14-L1.15 raise the risk, infer the range and read the identity tip", () => {
  const invalid = admitted({ risk: "medium" }, tgt({ error: "repair High risk in repo policy" }));
  assert.equal(invalid.inputs.a["risk"], "high");
  assert.equal(invalid.inputs.replay["risk"], "medium");
  assert.equal(invalid.inputs.loaded.invalid, true);
  const inferred = admitted({});
  assert.deepEqual([inferred.inputs.a["base"], inferred.inputs.a["head"]], [sha("b"), sha("a")]);
  assert.deepEqual([inferred.inputs.localTip, inferred.inputs.localRemote], [sha("c"), "origin"]);
  assert.deepEqual(inferred.calls.at(-1), ["identity", sha("c")]);
  assert.equal(inferred.inputs.missingPrHead, true);
  const explicit = admitted({ base: sha("e"), head: sha("f") });
  assert.deepEqual([explicit.inputs.a["base"], explicit.inputs.localTip], [sha("e"), null]);
  assert.deepEqual(explicit.calls.at(-1), ["identity", null]);
  const forge = admitted(FORGE);
  assert.deepEqual(forge.calls.at(-1), ["identity", STATE.base]);
  assert.deepEqual([forge.inputs.localRemote, forge.inputs.missingPrHead], [null, false]);
  assert.deepEqual([forge.inputs.a["base"], forge.inputs.a["head"]], [sha("b"), sha("a")]);
  const unreadable = "repo policy is not valid UTF-8";
  assert.deepEqual(shape(held({}, { identity: unreadable }).stop), preflight(unreadable));
});

void test("normalizeCanonicalTarget mirrors normalize_canonical_target", () => {
  const cases: [unknown, string | null][] = [
    ["github.com/O/R#12", "github.com/o/r#12"],
    ["GitHub.COM/o/r#1", "github.com/o/r#1"],
    ["A.B:443/X/Y#9", "a.b:443/X/Y#9"],
    ["localhost:8080/a/b#2", "localhost:8080/a/b#2"],
    ["a.b:65535/x/y#1", "a.b:65535/x/y#1"],
    ["github.com/X/Y.GIT#1", "github.com/x/y.git#1"],
    ["a.b/~x/y#1", "a.b/~x/y#1"],
    ["a.b:65536/x/y#1", null],
    ["12", null],
    ["a.b#1", null],
    ["éx#1", null],
    ["a.b:01/x/y#1", null],
    ["host/a/b#1", null],
    ["a..b/x/y#1", null],
    ["a.b/x#1", null],
    ["a.b/x/y.git#1", null],
    ["a.b/x/../y#1", null],
    ["a.b/x/y#01", null],
    ["a.b/x/y#1#2", null],
    ["a.b/x/y#1\n", null],
    ["user@a.b/x/y#1", null],
    ["https://a.b/x/y#1", null],
    ["a.b/é/y#1", null],
    [12, null],
  ];
  for (const [text, canonical] of cases)
    assert.equal(normalizeCanonicalTarget(text)?.canonical ?? null, canonical, String(text));
  assert.throws(() => normalizeCanonicalTarget("\u212Aexample.com/o/r#1"), Defer);
});
