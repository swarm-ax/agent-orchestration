// F9.11-F9.15 rows for P10, the rest of `_prepare_landing` after the live range read, and for
// `preparedLanding` (`PreflightFacts.prepare`) on the scripted git of base-world-harness; the
// prepare differential compares the rest with Python.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { landCheckCommand } from "../command.ts";
import type { ForgeItem } from "../forge-item.ts";
import type { JsonObject } from "../ports.ts";
import { LandingError } from "../stop.ts";
import { world, type Answer } from "./base-world-harness.process.test.ts";
import {
  LandingInvariant,
  effectCoordinates,
  policyBlobDigest,
  preparedLanding,
  prepareRange,
  pyJsonLoads,
  PyValueError,
  type PrepareInput,
  type PreparePorts,
  type PyObject,
  type RangeReadPorts,
} from "./entry.ts";
import { PyTypeError } from "./errors.ts";

const [B, H, R, X] = ["1a", "2b", "3c", "4d"].map((pair) => pair.repeat(20)) as [
  string,
  string,
  string,
  string,
];
const REF = "github.com/o/r#12";
const ITEM: ForgeItem = { repo: "github.com/o/r", itemId: "12" };
const A = {
  operation: "merge",
  ref: REF,
  risk: "high",
  adapter: "github",
  target: REF,
  receipt: null,
  write_receipt: "receipt.json",
  forge_state: null,
};
const RANGE = {
  repo: "github.com/o/r",
  target: REF,
  base: B,
  base_ref: "main",
  head: H,
  merge_queue: true,
  linked_issues: ["github.com/o/r#5"],
  draft: false,
};
const ORIGIN: Record<string, Answer> = {
  remote: { rc: 0, out: "origin\n" },
  "remote get-url -- origin": { rc: 0, out: "git@github.com:o/r.git\n" },
};
const BASE = { [`merge-base --all ${B} ${H}`]: { rc: 0, out: `${R}\n` } };
const py = (value: unknown): PyObject => pyJsonLoads(JSON.stringify(value)) as PyObject;

function git(
  spec: { local?: string[]; reads?: Record<string, Answer>; fetches?: Record<string, Answer> } = {},
) {
  const model = world({ local: [B, H], reads: { ...ORIGIN, ...BASE }, fetches: {}, ...spec });
  const observed: unknown[][] = [];
  const ports: PreparePorts = {
    exec: model.exec,
    env: { PATH: "/usr/bin" },
    clock: model.clock,
    gitDeadline: null,
    observePreflight: (a, item, current, base, saved) =>
      observed.push([a["_observed_range"] !== undefined, item, current, base, saved]),
  };
  return { ports, calls: model.calls, observed, local: model.local };
}

function prepare(
  a: Record<string, unknown>,
  input: Partial<PrepareInput> = {},
  spec: Parameters<typeof git>[0] = {},
) {
  const run = git(spec);
  const full: PrepareInput = {
    repoDir: "repo",
    oneCall: false,
    item: ITEM,
    current: py(RANGE),
    saved: null,
    freshReceipt: () => "orch.py land-check --write-receipt receipt.json",
    ...input,
  };
  try {
    return { got: prepareRange(run.ports, a, full), ...run };
  } catch (error) {
    return { got: error, ...run };
  }
}

const valueError = (text: string) => (error: unknown) =>
  error instanceof PyValueError && error.message === text;

void test("F9.15: the coordinates, the observed range, the retry command and the review range", () => {
  const a: Record<string, unknown> = { ...A };
  const { got, observed, calls } = prepare(a);
  assert.deepEqual(got, [
    ["repo", "github.com/o/r"],
    ["target", REF],
    ["base_tip", B],
    ["base_ref", "main"],
    ["head", H],
    ["ref", REF],
    ["risk", "high"],
  ]);
  assert.deepEqual(a["_observed_range"], effectCoordinates(py(RANGE)));
  assert.deepEqual([...effectCoordinates(py(RANGE)).keys()].sort(), Object.keys(RANGE).sort());
  assert.deepEqual(a["_auto_fetched_commits"], []);
  assert.equal(a["_landing_retry_command"], landCheckCommand({ ...A }, []));
  assert.deepEqual([a["base"], a["head"]], [R, H]);
  assert.deepEqual(observed, [[true, ITEM, py(RANGE), R, null]]);
  assert.ok(!calls.some((call) => call.includes("fetch")));
  // The retry command comes before P10 sets the review range.
  for (const [removal, args] of [
    ["PR_kw", ["--retry-removed", "PR_kw"]],
    ["", []],
  ] as const) {
    const retried: Record<string, unknown> = { ...A, retry_removed: removal };
    prepare(retried);
    const expected = landCheckCommand({ ...A, retry_removed: removal }, args);
    assert.equal(retried["_landing_retry_command"], expected);
  }
});

void test("F9.11: an approved range must be the observed one, before any git", () => {
  const same: Record<string, unknown> = { ...A, _approved_range: effectCoordinates(py(RANGE)) };
  assert.ok(Array.isArray(prepare(same).got));
  const moved = py({ ...RANGE, draft: true });
  const a: Record<string, unknown> = { ...A, _approved_range: effectCoordinates(moved) };
  const { got, calls } = prepare(a);
  const retry = landCheckCommand({ ...A }, [], ["head", "base"]);
  assert.ok(valueError(`forge range changed since approval; run ${retry}`)(got));
  assert.deepEqual(calls, []);
  assert.deepEqual(a["_observed_range"], effectCoordinates(py(RANGE)));
  for (const approved of [[], 7, "bad", null]) {
    const invalid = prepare({ ...A, _approved_range: approved });
    assert.ok(valueError(`forge range changed since approval; run ${retry}`)(invalid.got));
    assert.deepEqual(invalid.calls, []);
  }
});

void test("F9.12: the missing range commits are fetched, then the receipt is checked", () => {
  const fetches = { [`origin ${H}`]: { rc: 0, brings: [H] } };
  const a: Record<string, unknown> = { ...A };
  const fetched = prepare(a, {}, { local: [B], fetches });
  assert.ok(Array.isArray(fetched.got));
  assert.deepEqual(a["_auto_fetched_commits"], [H]);
  // Python's set of fetched commits comes back sorted, not in the order of the fetches. Without
  // `--operation`, Python's own `_prepare_landing` admits a `--write-receipt` landing this far.
  const both = { [`origin ${X}`]: { rc: 0, brings: [X] }, [`origin ${H}`]: { rc: 0, brings: [H] } };
  const reads = { ...ORIGIN, [`merge-base --all ${X} ${H}`]: { rc: 0, out: `${R}\n` } };
  const later: Record<string, unknown> = { ...A, operation: null };
  prepare(later, { current: py({ ...RANGE, base: X }) }, { local: [], reads, fetches: both });
  assert.deepEqual(later["_auto_fetched_commits"], [H, X]);
  const saved = py({ decision: "land", linked_issues: ["github.com/o/r#6"] });
  const fresh = "orch.py land-check --fresh";
  const checked = prepare({ ...A }, { saved, freshReceipt: () => fresh }, { local: [B], fetches });
  assert.ok(
    valueError(`receipt linked_issues do not match live forge state; rerun ${fresh}`)(checked.got),
  );
  assert.ok(checked.local.has(H));
  const digest = policyBlobDigest("c".repeat(40), "e".repeat(40));
  const coordinates = {
    decision: "land",
    linked_issues: ["github.com/o/r#5"],
    repo: "github.com/o/r",
    target: REF,
    base_tip: B,
    base_ref: "main",
    head: H,
    ref: REF,
    risk: "high",
    policy_blob_oid: digest,
  };
  assert.ok(Array.isArray(prepare({ ...A }, { saved: py(coordinates) }).got));
  const risky = prepare(
    { ...A },
    { saved: py({ ...coordinates, risk: "low" }), freshReceipt: () => fresh },
  );
  assert.ok(
    valueError(`receipt does not match the forge range or item; rerun ${fresh}`)(risky.got),
  );
});

void test("F9.13: without a unique merge base, a one-call landing names the fetch", () => {
  const text = "fetch both forge commits and ensure they have a unique merge base";
  const reads = { ...ORIGIN, [`merge-base --all ${B} ${H}`]: { rc: 0, out: `${R}\n${X}\n` } };
  for (const [oneCall, extra, recovery] of [
    [false, {}, undefined],
    [true, {}, "git -C repo fetch origin"],
    [true, { _observed_landing: true }, `git -C repo fetch origin ${B} refs/pull/12/head`],
    [true, { _observed_landing: true, adapter: "gitlab" }, "git -C repo fetch origin"],
  ] as const) {
    const a: Record<string, unknown> = { ...A, ...extra };
    const { got } = prepare(a, { oneCall }, { reads });
    assert.ok(valueError(text)(got), JSON.stringify(extra));
    assert.equal(a["_landing_recovery"], recovery);
    assert.equal(a["base"], undefined);
  }
  const remote = { remote: { rc: 0, out: "" } };
  const a: Record<string, unknown> = { ...A };
  prepare(a, { oneCall: true, repoDir: "my repo" }, { reads: { ...reads, ...remote } });
  assert.equal(a["_landing_recovery"], "git -C 'my repo' fetch origin");
});

void test("F9.14: a supplied --base or --head must be the live range, lowered", () => {
  assert.ok(Array.isArray(prepare({ ...A, base: R.toUpperCase(), head: H.toUpperCase() }).got));
  for (const extra of [
    { base: X },
    { head: X },
    { base: "é" },
    { head: "Ｆ".repeat(40) },
    { base: "" },
  ]) {
    const a: Record<string, unknown> = { ...A, ...extra };
    const { got, observed } = prepare(a);
    const command = landCheckCommand(a, ["--base", R, "--head", H], ["base", "head"]);
    assert.ok(valueError(`live review range is ${R}..${H}; rerun with ${command}`)(got));
    assert.deepEqual(observed, []);
    assert.equal(a["_landing_retry_command"], undefined);
  }
});

void test("invalid namespace and receipt fields stop before any git or write", () => {
  for (const [extra, saved] of [
    [{ _wait_checks_deadline: "soon" }, null],
    [{ retry_removed: 7 }, null],
    [{}, py({ decision: "land", base_tip: 7 })],
    [{}, py({ decision: "land", base: ["x"] })],
  ] as const) {
    const a: Record<string, unknown> = { ...A, ...extra };
    const { got, calls } = prepare(a, { saved });
    assert.ok(
      saved === null ? got instanceof LandingInvariant : got instanceof Defer,
      JSON.stringify(extra),
    );
    assert.deepEqual([calls, a], [[], { ...A, ...extra }]);
  }
  const head = prepare({ ...A }, { current: py({ ...RANGE, head: 7 }) });
  assert.ok(head.got instanceof LandingInvariant);
});

void test("a land receipt checks astral linked issues and raises type errors after fetching", () => {
  const missing = { local: [], fetches: { [`origin ${B}`]: { rc: 0, brings: [B] } } };
  const astral = py({
    decision: "land",
    linked_issues: ["github.com/o/r#5", "github.com/o/r#\u{1F600}"],
  });
  const mismatch = prepare({ ...A }, { saved: astral }, missing);
  assert.ok(mismatch.got instanceof PyValueError);
  assert.ok(mismatch.got.message.startsWith("receipt linked_issues do not match"));
  assert.deepEqual([...mismatch.local], [B]);
  // Other receipts never compare the issues, so they fetch.
  const queued = prepare(
    { ...A },
    { saved: py({ decision: "queued", linked_issues: ["#\u{1F600}"] }) },
    missing,
  );
  assert.deepEqual([...queued.local], [B]);
  // Python's `canonical_linked_issues(7)` raises after the fetch, and so does the port.
  const current = py({ ...RANGE, linked_issues: 7 });
  const typed = prepare(
    { ...A },
    { current, saved: py({ decision: "land", linked_issues: [] }) },
    missing,
  );
  assert.ok(typed.got instanceof PyTypeError);
  assert.deepEqual([...typed.local], [B]);
});

/** The range read's ports for one range. */
function reader(range: unknown = RANGE, readError?: Error): RangeReadPorts {
  return {
    read: () => {
      if (readError !== undefined) throw readError;
      return py(range);
    },
    hasForgeRepo: () => true,
    oneCallState: () => [H, "main", ["github.com/o/r#5"]],
    adapterAdmission: () => undefined,
    closingIssues: () => ["github.com/o/r#5"],
  };
}

void test("preparedLanding: the read and P10 on a copy, and their ValueError as the landing's", () => {
  const run = git();
  const a = { ...A };
  const facts = { range: reader(), git: run.ports, repoDir: "repo" };
  const { a: after, prepared, preflight } = preparedLanding(facts, a, false, null);
  assert.deepEqual(a, A);
  assert.deepEqual([after["base"], after["head"]], [R, H]);
  assert.deepEqual(prepared.item, ITEM);
  assert.deepEqual([prepared.state.base, prepared.state.head], [B, H]);
  // `LandingPreflight(item, current, coordinates, saved)`, as `_finish_landing` takes it.
  assert.deepEqual(preflight.item, ITEM);
  assert.deepEqual([preflight.current.get("head"), preflight.saved], [H, null]);
  assert.deepEqual(preflight.coordinates.at(-1), ["risk", "high"]);
  const reads = { ...ORIGIN, [`merge-base --all ${B} ${H}`]: { rc: 1 } };
  const missing = { ...facts, git: git({ reads }).ports };
  assert.throws(
    () => preparedLanding(missing, { ...A }, true, null),
    (error: unknown) =>
      error instanceof LandingError &&
      error.message === "fetch both forge commits and ensure they have a unique merge base" &&
      error.recovery === "git -C repo fetch origin",
  );
  const failed = { ...facts, range: reader(RANGE, new PyValueError("forge read failed")) };
  assert.throws(
    () => preparedLanding(failed, { ...A }, false, null),
    (error: unknown) =>
      error instanceof LandingError &&
      error.message === "forge read failed" &&
      error.recovery === undefined,
  );
  const odd = { ...facts, range: reader({ ...RANGE, head: 7 }) };
  assert.throws(() => preparedLanding(odd, { ...A }, false, null), Defer);
  // A queued receipt keeps its coordinates but not the base tip, which the queue may move.
  const saved: JsonObject = {
    decision: "queued",
    version: 1,
    repo: "github.com/o/r",
    target: REF,
    base_tip: X,
    base_ref: "main",
    head: H,
    ref: REF,
    risk: "high",
  };
  const queued = preparedLanding(
    facts,
    { ...A, receipt: "r.json", operation: "merge" },
    false,
    saved,
  );
  assert.equal(queued.a["head"], H);
  assert.deepEqual(queued.preflight.saved, new Map(Object.entries(saved)));
});
