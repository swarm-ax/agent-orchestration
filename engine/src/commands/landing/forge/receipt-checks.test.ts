// F10.18-F10.25 rows for the range read again before an effect (`verify_live_range`) and the saved
// receipt checks (`check_preflight_receipt`, `align_saved_receipt`) on the scripted git of
// base-world-harness.process.test.ts; the receipt differential compares the rest with Python.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ForgeItem } from "../forge-item.ts";
import { T0, world } from "./base-world-harness.process.test.ts";
import type { Answer } from "./base-world-harness.process.test.ts";
import {
  alignSavedReceipt,
  checkPreflightReceipt,
  LandingRetry,
  policyBlobDigest,
  PyKeyError,
  PyValueError,
  strictNonBaseEqual,
  verifyLiveRange,
} from "./entry.ts";
import type { LiveRangeCheck, LocalGitPorts, PyJson, PyObject, SavedReceipt } from "./entry.ts";

const [O, N, H, R, X] = ["1a", "2b", "3c", "4d", "5e"].map((pair) => pair.repeat(20)) as [
  string,
  string,
  string,
  string,
  string,
];
const [T1, B1, B2, A1] = ["a", "c", "d", "e"].map((char) => char.repeat(40)) as [
  string,
  string,
  string,
  string,
];
const ITEM: ForgeItem = { repo: "github.com/o/r", itemId: "12" };
const DIGEST = policyBlobDigest(B1, A1);
const OTHER = policyBlobDigest(B2, A1);
const FRESH = "orch.py land-check --fresh";
const MOVED = "forge range changed before execution";
const row = (mode: string, type: string, oid: string, name: string) =>
  `${mode} ${type} ${oid}\t${name}\0`;
const ROOT = row("040000", "tree", T1, ".agents") + row("100644", "blob", A1, "AGENTS.md");
/** Both tips keep the policy of DIGEST, O is an ancestor of N, and the merge base stays R. */
const READS: Record<string, Answer> = {
  [`ls-tree -z ${O} -- .agents AGENTS.md`]: { rc: 0, out: ROOT },
  [`ls-tree -z ${N} -- .agents AGENTS.md`]: { rc: 0, out: ROOT },
  [`ls-tree -z ${T1} -- orchestration.md`]: {
    rc: 0,
    out: row("100644", "blob", B1, "orchestration.md"),
  },
  [`merge-base --is-ancestor ${O} ${N}`]: { rc: 0 },
  [`merge-base --is-ancestor ${H} ${N}`]: { rc: 1 },
  [`merge-base --all ${N} ${H}`]: { rc: 0, out: `${R}\n` },
};
const FORCED = { [`merge-base --is-ancestor ${O} ${N}`]: { rc: 1 } };

function git(reads: Record<string, Answer> = {}) {
  const model = world({ local: [O, N, H], reads: { ...READS, ...reads }, fetches: {} });
  const ports: LocalGitPorts = {
    exec: model.exec,
    env: { PATH: "/usr/bin" },
    clock: model.clock,
    gitDeadline: null,
  };
  return { ports, calls: model.calls };
}

const dict = (fields: Record<string, PyJson>): PyObject => new Map(Object.entries(fields));
const range = (fields: Record<string, PyJson> = {}): PyObject =>
  dict({
    repo: "github.com/o/r",
    target: "github.com/o/r#12",
    base_ref: "main",
    head: H,
    merge_queue: true,
    draft: false,
    linked_issues: ["github.com/o/r#2", "github.com/o/r#1"],
    base: O,
    policy_blob_oid: DIGEST,
    ...fields,
  });

/** `ValueError(text)` and no subclass of it, or the retry class when one is named. */
const raised =
  (text: string, kind: new (message: string) => Error = PyValueError) =>
  (error: unknown): boolean =>
    error instanceof kind &&
    (kind !== PyValueError || !(error instanceof LandingRetry)) &&
    error.message === text;

function verify(live: PyObject, check: Partial<LiveRangeCheck>, reads = {}, current = range()) {
  const run = git(reads);
  const options: LiveRangeCheck = { reviewedBase: R, useQueue: true, item: ITEM, ...check };
  try {
    return { got: verifyLiveRange(run.ports, "repo", current, live, options), calls: run.calls };
  } catch (error) {
    return { got: error, calls: run.calls };
  }
}

void test("F10.18: every range field but the base must match, linked issues as a set", () => {
  const current = range();
  const reordered = ["github.com/o/r#1", "github.com/o/r#2", "github.com/o/r#1", 7, ""];
  assert.ok(strictNonBaseEqual(range({ linked_issues: reordered, base: N }), current));
  for (const [key, value] of [
    ["repo", "github.com/o/s"],
    ["target", "github.com/o/r#13"],
    ["base_ref", "dev"],
    ["head", R],
    ["merge_queue", false],
    ["draft", true],
    ["linked_issues", ["github.com/o/r#1"]],
  ] as const) {
    const { got, calls } = verify(range({ [key]: value }), {});
    assert.ok(raised(MOVED)(got), key);
    assert.deepEqual(calls, []);
  }
  const custom = { retry: LandingRetry, driftMessage: "range drifted" };
  assert.ok(raised("range drifted", LandingRetry)(verify(range({ draft: true }), custom).got));
});

void test("F10.18a: an unmoved base passes unless its live blob left the anchor", () => {
  const changed = "target policy changed on base branch before execution";
  for (const [fields, expected, reason] of [
    [{ policy_blob_oid: OTHER }, DIGEST, changed],
    [{ policy_blob_oid: 7 }, DIGEST, changed],
    [{ policy_blob_oid: DIGEST }, DIGEST, null],
    [{ policy_blob_oid: null }, DIGEST, null],
    [{ policy_blob_oid: OTHER }, "", null],
    [{ policy_blob_oid: OTHER }, null, null],
  ] as const) {
    const live = range(fields);
    const { got, calls } = verify(live, { expectedPolicyBlob: expected });
    assert.ok(reason === null ? got === live : raised(reason)(got), JSON.stringify(fields));
    assert.deepEqual(calls, []);
  }
  const live = new Map(range());
  live.delete("policy_blob_oid");
  assert.equal(verify(live, { expectedPolicyBlob: OTHER }).got, live);
});

void test("F10.18b and F10.18c: a moved base needs the queue, no merged check and the invariance", () => {
  const moved = range({ base: N });
  for (const check of [{ useQueue: false }, { mergedResultCheck: "required" }]) {
    const { got, calls } = verify(moved, check);
    assert.ok(raised(MOVED)(got), JSON.stringify(check));
    assert.deepEqual(calls, []);
  }
  assert.equal(verify(moved, { mergedResultCheck: "" }).got, moved);
  const unset = { policy_blob_oid: null };
  for (const [check, reads, fields, reason] of [
    [{}, {}, {}, null],
    [{ retry: LandingRetry }, FORCED, {}, "target branch was force-pushed"],
    [{ reviewedBase: X }, {}, {}, "merge-base changed on target branch"],
    [{ deadline: T0 }, {}, {}, "target policy blob could not be verified"],
    // Without an anchor of its own, the check takes the current range's, which O's tree does not
    // match.
    [{}, {}, unset, "receipt policy_blob_oid does not match original base tip"],
    [{ expectedPolicyBlob: DIGEST }, {}, unset, null],
  ] as const) {
    const current = range(fields === unset ? { policy_blob_oid: OTHER } : {});
    const live = range({ base: N, ...fields });
    const { got } = verify(live, check, reads, current);
    const kind = "retry" in check ? LandingRetry : PyValueError;
    const where = JSON.stringify([check, reads, fields]);
    assert.ok(
      reason === null ? got === live : raised(`${reason} before execution`, kind)(got),
      where,
    );
  }
  const live = range({ base: N, policy_blob_oid: OTHER });
  const { got, calls } = verify(live, { expectedPolicyBlob: DIGEST });
  assert.ok(raised("target policy changed on base branch before execution")(got));
  assert.deepEqual(calls, []);
});

void test("F10.18c: the GitHub adapter fetches a missing head's PR ref on any host", () => {
  const item: ForgeItem = { repo: "ghe.example/o/r", itemId: "12" };
  const remote: Record<string, Answer> = {
    remote: { rc: 0, out: "origin\n" },
    "remote get-url -- origin": { rc: 0, out: "git@ghe.example:o/r.git\n" },
  };
  const fetches = {
    [`origin ${H}`]: { rc: 1 },
    "origin refs/pull/12/head": { rc: 0, brings: [H] },
  };
  for (const [adapter, reason] of [
    ["github", null],
    [null, "moved target commit could not be fetched before execution"],
  ] as const) {
    const model = world({ local: [O, N], reads: { ...READS, ...remote }, fetches });
    const ports = {
      exec: model.exec,
      env: { PATH: "/usr/bin" },
      clock: model.clock,
      gitDeadline: null,
    };
    const live = range({ base: N });
    const check = { reviewedBase: R, useQueue: true, item, adapter };
    let got: unknown;
    try {
      got = verifyLiveRange(ports, "repo", range(), live, check);
    } catch (error) {
      got = error;
    }
    assert.ok(reason === null ? got === live : raised(reason)(got), String(adapter));
  }
});

const receipt = (fields: Record<string, PyJson> = {}): PyObject =>
  dict({
    decision: "land",
    linked_issues: ["github.com/o/r#1", "github.com/o/r#2"],
    queue: true,
    base: R,
    base_tip: O,
    head: H,
    target: "github.com/o/r#12",
    policy_blob_oid: DIGEST,
    ...fields,
  });
const COORDINATES = (tip: string) =>
  [
    ["target", "github.com/o/r#12"],
    ["base_tip", tip],
    ["head", H],
  ] as const;

function preflight(saved: PyObject, current: PyObject, reads = {}) {
  const run = git(reads);
  const namespace: Record<string, unknown> = { adapter: "github", base: X };
  const check: SavedReceipt = { repoDir: "repo", item: ITEM, current, saved, freshReceipt: FRESH };
  try {
    checkPreflightReceipt(run.ports, namespace, check, COORDINATES(current.get("base") as string));
    return { got: null, a: namespace, calls: run.calls };
  } catch (error) {
    return { got: error, a: namespace, calls: run.calls };
  }
}

void test("F10.20-F10.23: a receipt's linked issues, anchor, invariance and coordinates", () => {
  const rerun = (text: string) => raised(`${text}; rerun ${FRESH}`);
  const issues = "receipt linked_issues do not match live forge state";
  const anchor = "receipt lacks a valid policy_blob_oid anchor";
  const coordinates = "receipt does not match the forge range or item";
  const [here, moved] = [range(), range({ base: N })];
  for (const [saved, current, reads, reason] of [
    [receipt({ linked_issues: "github.com/o/r#1" }), here, {}, issues],
    [receipt({ linked_issues: ["github.com/o/r#1"] }), here, {}, issues],
    [receipt({ linked_issues: null, decision: "queued" }), here, {}, null],
    [receipt(), here, {}, null],
    [receipt({ policy_blob_oid: DIGEST.toUpperCase() }), moved, {}, anchor],
    [receipt({ policy_blob_oid: null }), moved, {}, anchor],
    [receipt(), moved, FORCED, "target branch was force-pushed"],
    // The reviewed base is the receipt's own, not `a.base`.
    [receipt({ base: X }), moved, {}, "merge-base changed on target branch"],
    [receipt({ queue: 1 }), moved, {}, coordinates],
    [receipt({ decision: "queued" }), moved, {}, null],
    [receipt({ decision: "queued", head: R }), moved, {}, coordinates],
    [receipt({ head: R }), here, {}, coordinates],
    [receipt({ target: null }), here, {}, coordinates],
  ] as const) {
    const { got, a } = preflight(saved, current, reads);
    assert.ok(reason === null ? got === null : rerun(reason)(got), JSON.stringify([...saved]));
    const invariant = reason === null && saved.get("decision") === "land" && current === moved;
    assert.equal(a["_queue_base_invariant"], invariant ? N : undefined);
  }
  const passed = preflight(receipt(), moved);
  assert.deepEqual([passed.got, passed.a["_queue_base_invariant"]], [null, N]);
  const unmoved = preflight(receipt({ policy_blob_oid: null }), here);
  assert.deepEqual([unmoved.got, unmoved.calls], [null, []]);
});

function align(
  saved: PyObject,
  options: { useQueue?: boolean; mergedCheck?: PyJson; policyBlob?: PyJson },
  reads = {},
) {
  const run = git(reads);
  const check: SavedReceipt = {
    repoDir: "repo",
    item: ITEM,
    current: range({ base: N }),
    saved,
    freshReceipt: FRESH,
  };
  const all = { useQueue: true, mergedCheck: null, policyBlob: null, ...options };
  try {
    return alignSavedReceipt(run.ports, { adapter: "github", base: R }, check, all);
  } catch (error) {
    return error;
  }
}

void test("F10.24 and F10.25: a queued receipt takes the live tip; a land receipt needs the invariance", () => {
  const queued = receipt({ decision: "queued", policy_blob_oid: null });
  const bare = new Map(queued);
  bare.delete("policy_blob_oid");
  assert.deepEqual(
    align(bare, { policyBlob: OTHER }),
    new Map(bare).set("base_tip", N).set("policy_blob_oid", OTHER),
  );
  assert.deepEqual(align(queued, { policyBlob: OTHER }), new Map(queued).set("base_tip", N));
  assert.deepEqual(align(bare, { policyBlob: "" }), new Map(bare).set("base_tip", N));
  assert.equal(bare.get("base_tip"), O);
  const land = receipt();
  assert.deepEqual(align(land, {}), new Map(land).set("base_tip", N));
  const rerun = (text: string) => raised(`${text}; rerun ${FRESH}`);
  assert.ok(
    rerun("receipt lacks a valid policy_blob_oid anchor")(
      align(receipt({ policy_blob_oid: "" }), {}),
    ),
  );
  assert.ok(rerun("target branch was force-pushed")(align(land, {}, FORCED)));
  // The reviewed base is `a.base`, not the receipt's.
  assert.deepEqual(
    align(receipt({ base: X }), {}),
    new Map(receipt({ base: X })).set("base_tip", N),
  );
  for (const [saved, options] of [
    [land, { mergedCheck: "required" }],
    [land, { useQueue: false }],
    [queued, { useQueue: false }],
    [receipt({ base_tip: N, policy_blob_oid: null }), {}],
    [receipt({ decision: "hold" }), {}],
  ] as const)
    assert.equal(align(saved, options), saved, JSON.stringify([[...saved], options]));
  const undecided = new Map(land);
  undecided.delete("decision");
  assert.equal(align(undecided, { useQueue: false }), undecided);
  assert.ok(align(undecided, {}) instanceof PyKeyError);
});
