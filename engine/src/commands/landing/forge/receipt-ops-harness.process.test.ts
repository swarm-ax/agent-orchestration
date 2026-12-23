// Seeded operations for the receipt differential: each takes a base check of
// base-ops-harness.process.test.ts (its world, tips, head, reviewed base and anchors) and builds the
// live ranges and saved receipts `verify_live_range`, `check_preflight_receipt` and
// `align_saved_receipt` read, with fields that drift, issues in another order, and receipts with
// every decision, queue flag and coordinate.
import { baseOp, SHA } from "./base-ops-harness.process.test.ts";
import type { BaseOp } from "./base-ops-harness.process.test.ts";
import { generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";

export type ReceiptOp = Omit<BaseOp, "kind"> & {
  readonly kind: "live" | "preflight" | "align";
  readonly current: Readonly<Record<string, unknown>>;
  readonly live?: Readonly<Record<string, unknown>>;
  readonly saved?: Readonly<Record<string, unknown>>;
  readonly coordinates?: Readonly<Record<string, unknown>>;
  readonly options: Readonly<Record<string, unknown>>;
};

const REF = "github.com/o/r#12";
const ISSUES = ["github.com/o/r#2", "github.com/o/r#1"];
const DRIFT: Readonly<Record<string, unknown>> = {
  repo: "github.com/o/s",
  target: "github.com/o/r#13",
  base_ref: "dev",
  head: SHA.X,
  merge_queue: false,
  draft: true,
  linked_issues: ["github.com/o/r#1"],
};

/** `fields` without `key` at `odds`. */
function dropped(gen: Gen, fields: Record<string, unknown>, key: string, odds: number) {
  if (gen.next() < odds) delete fields[key];
  return fields;
}

/** The range a forge read gives for the check's head, at `base`. */
function range(gen: Gen, c: Readonly<Record<string, unknown>>, base: unknown, blob: unknown) {
  const fields: Record<string, unknown> = {
    repo: "github.com/o/r",
    target: REF,
    base_ref: "main",
    head: c["head"],
    merge_queue: true,
    draft: false,
    linked_issues: ISSUES,
    base,
    policy_blob_oid: blob,
  };
  return dropped(gen, fields, "policy_blob_oid", 0.1);
}

/** `current` read again: the base moved or not, maybe one other field drifted, the issues maybe in
 * another order. */
function reread(gen: Gen, c: Readonly<Record<string, unknown>>, current: Record<string, unknown>) {
  const base = gen.next() < 0.3 ? current["base"] : c["newTip"];
  const live = range(gen, c, base, c["live"]);
  const roll = gen.next();
  if (roll < 0.1) {
    const key = gen.pick(Object.keys(DRIFT));
    live[key] = DRIFT[key];
  } else if (roll < 0.4) live["linked_issues"] = [...[...ISSUES].reverse(), ISSUES[0], 7, ""];
  return live;
}

/** A receipt for `current`'s coordinates, with every decision and queue flag, and maybe one
 * coordinate or the issues off. */
function receipt(
  gen: Gen,
  c: Readonly<Record<string, unknown>>,
  coordinates: Record<string, unknown>,
) {
  const saved: Record<string, unknown> = {
    ...coordinates,
    decision: gen.pick(["land", "land", "land", "queued", "queued", "hold"]),
    linked_issues: gen.next() < 0.75 ? ISSUES : gen.pick<unknown>([[ISSUES[1]], ISSUES[0], null]),
    queue: gen.next() < 0.75 ? true : gen.pick<unknown>([1, false]),
    base_tip: gen.next() < 0.8 ? c["oldTip"] : coordinates["base_tip"],
    base: c["reviewedBase"],
    policy_blob_oid: c["expected"],
  };
  if (gen.next() < 0.12) {
    const key = gen.pick(["head", "risk", "target", "base_ref", "ref"]);
    saved[key] = key === "head" ? SHA.X : "other";
  }
  dropped(gen, saved, "decision", 0.03);
  dropped(gen, saved, "queue", 0.05);
  return dropped(gen, saved, "policy_blob_oid", 0.08);
}

function receiptOp(gen: Gen): ReceiptOp {
  let op = baseOp(gen);
  while (op.kind !== "invariant") op = baseOp(gen);
  const c = op.check ?? {};
  const current = range(
    gen,
    c,
    c["oldTip"],
    gen.pick([c["expected"], c["expected"], null, c["live"]]),
  );
  const live = reread(gen, c, current);
  const roll = gen.next();
  const { check: _check, require: _require, ...common } = op;
  if (roll < 0.4) {
    const options = {
      reviewedBase: c["reviewedBase"],
      useQueue: gen.next() < 0.85,
      mergedResultCheck: gen.pick<unknown>([null, null, null, "", "required"]),
      expectedPolicyBlob: gen.pick<unknown>([c["expected"], c["expected"], null, ""]),
      retry: gen.next() < 0.5 ? "LandingRetry" : null,
      driftMessage: gen.next() < 0.3 ? "forge range drifted" : null,
    };
    return { ...common, kind: "live", current, live, options };
  }
  // The receipt checks read the range after the move.
  const coordinates = {
    repo: "github.com/o/r",
    target: REF,
    base_tip: live["base"],
    base_ref: "main",
    head: live["head"],
    ref: REF,
    risk: "high",
  };
  const saved = receipt(gen, c, coordinates);
  if (roll < 0.7) {
    const options = { fresh: "orch.py land-check --write-receipt r.json" };
    return { ...common, kind: "preflight", current: live, saved, coordinates, options };
  }
  const options = {
    useQueue: gen.next() < 0.85,
    mergedCheck: gen.pick<unknown>([null, null, null, "", "required"]),
    policyBlob: gen.pick<unknown>([null, "", c["expected"], c["live"]]),
    aBase: c["reviewedBase"],
    fresh: "orch.py land-check --write-receipt r.json",
  };
  return { ...common, kind: "align", current: live, saved, options };
}

/** `count` operations from `seed`. */
export function receiptOperations(seed: number, count: number): ReceiptOp[] {
  const gen = generator(seed);
  return Array.from({ length: count }, () => receiptOp(gen));
}

/** The Python calls of the three kinds for base-world-harness's oracle. */
export const RECEIPT_CALLS = String.raw`
import types
LandingRetry = orch._sibling_module("orch_landing").LandingRetry

def live_call(op, item):
    o, live = op["options"], op["live"]
    extra = {} if o["driftMessage"] is None else {"drift_message": o["driftMessage"]}
    got = base.verify_live_range(
        core, "repo", op["current"], live, reviewed_base=o["reviewedBase"], use_queue=o["useQueue"],
        merged_result_check=o["mergedResultCheck"], adapter=op["adapter"], item=item,
        expected_policy_blob=o["expectedPolicyBlob"],
        retry_exc=LandingRetry if o["retry"] else ValueError, timeout=op["timeout"],
        deadline=at(op["deadline"]), **extra)
    return "live" if got is live else got

def preflight_call(op, item):
    a = types.SimpleNamespace(adapter=op["adapter"], base="unused")
    base.check_preflight_receipt(
        core, a, "repo", item, op["current"], op["coordinates"], op["saved"], op["options"]["fresh"])
    return vars(a).get("_queue_base_invariant")

def align_call(op, item):
    o = op["options"]
    a = types.SimpleNamespace(adapter=op["adapter"], base=o["aBase"])
    got = base.align_saved_receipt(
        core, a, "repo", item, op["current"], op["saved"], use_queue=o["useQueue"],
        merged_check=o["mergedCheck"], policy_blob=o["policyBlob"], fresh_receipt=o["fresh"])
    return "saved" if got is op["saved"] else got

EXTRA.update(live=live_call, preflight=preflight_call, align=align_call)
`;
