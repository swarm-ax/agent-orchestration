// F10.18-F10.25: `verifyLiveRange`, `checkPreflightReceipt` and `alignSavedReceipt` against Python's
// real functions over seeded scripted worlds (receipt-ops-harness.process.test.ts): the outcome
// with the error's class and text, the commits the checkout ends with and, without Python's git
// cache, every git call with its timeout.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { parseForgeItem } from "../forge-item.ts";
import { python, T0, world } from "./base-world-harness.process.test.ts";
import type { Call } from "./base-world-harness.process.test.ts";
import {
  alignSavedReceipt,
  checkPreflightReceipt,
  LandingRetry,
  pyJsonLoads,
  PyKeyError,
  PyValueError,
  verifyLiveRange,
} from "./entry.ts";
import type { LocalGitPorts, PyJson, PyObject } from "./entry.ts";
import { RECEIPT_CALLS, receiptOperations } from "./receipt-ops-harness.process.test.ts";
import type { ReceiptOp } from "./receipt-ops-harness.process.test.ts";

const at = (offset: number | null) => (offset === null ? null : T0 + offset);
const py = (value: unknown): PyObject => pyJsonLoads(JSON.stringify(value)) as PyObject;
const plain = (value: unknown): unknown =>
  value instanceof Map
    ? Object.fromEntries([...value].map(([key, item]) => [key, plain(item)]))
    : Array.isArray(value)
      ? value.map(plain)
      : value;

function call(ports: LocalGitPorts, op: ReceiptOp): unknown {
  const item = op.target === null ? undefined : parseForgeItem(op.target);
  const o = op.options;
  const current = py(op.current);
  if (op.kind === "live") {
    const live = py(op.live);
    const got = verifyLiveRange(ports, "repo", current, live, {
      reviewedBase: o["reviewedBase"] as PyJson,
      useQueue: o["useQueue"] === true,
      mergedResultCheck: o["mergedResultCheck"] as PyJson,
      adapter: op.adapter,
      item,
      expectedPolicyBlob: o["expectedPolicyBlob"] as PyJson,
      ...(o["retry"] === null ? {} : { retry: LandingRetry }),
      ...(o["driftMessage"] === null ? {} : { driftMessage: o["driftMessage"] as string }),
      timeout: op.timeout,
      deadline: at(op.deadline),
    });
    return got === live ? "live" : plain(got);
  }
  const saved = py(op.saved);
  const check = { repoDir: "repo", item, current, saved, freshReceipt: String(o["fresh"]) };
  if (op.kind === "preflight") {
    const a: Record<string, unknown> = { adapter: op.adapter, base: "unused" };
    const coordinates = Object.entries(op.coordinates ?? {}) as [string, PyJson][];
    checkPreflightReceipt(ports, a, check, coordinates);
    return a["_queue_base_invariant"] ?? null;
  }
  const options = {
    useQueue: o["useQueue"] === true,
    mergedCheck: o["mergedCheck"] as PyJson,
    policyBlob: o["policyBlob"] as PyJson,
  };
  const got = alignSavedReceipt(ports, { adapter: op.adapter, base: o["aBase"] }, check, options);
  return got === saved ? "saved" : plain(got);
}

/** Python's outcome for what the port raised: the class and the text, the class alone for a
 * KeyError, whose text is the key's repr. */
function raised(error: unknown): unknown[] {
  if (error instanceof LandingRetry) return ["raise", "LandingRetry", error.message];
  if (error instanceof PyValueError) return ["raise", "ValueError", error.message];
  if (error instanceof PyKeyError) return ["raise", "KeyError"];
  throw error;
}

/** `[outcome, calls, local]`, or what a defer left. */
function typescript(op: ReceiptOp) {
  const model = world(op.world);
  const ports: LocalGitPorts = {
    exec: model.exec,
    env: { PATH: "/usr/bin" },
    clock: model.clock,
    gitDeadline: at(op.gitDeadline),
  };
  const local = () => [...model.local].sort();
  const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
  try {
    return json([["ok", call(ports, op)], model.calls, local()]) as [unknown[], Call[], string[]];
  } catch (error) {
    if (error instanceof Defer)
      return { deferred: error.message, calls: json(model.calls) as Call[], local: local() };
    return json([raised(error), model.calls, local()]) as [unknown[], Call[], string[]];
  }
}

/** The label a row counts toward: the kind, then the answer or the error's text before any
 * rerun command. */
function label(op: ReceiptOp, outcome: unknown[]): string {
  if (outcome[0] === "raise")
    return `${op.kind}: ${String(outcome[2] ?? outcome[1]).split("; rerun")[0]}`;
  const value = outcome[1];
  if (op.kind === "preflight") return `preflight: ${value === null ? "passed" : "invariant"}`;
  return `${op.kind}: ${typeof value === "string" ? value : "aligned"}`;
}

const LABELS = [
  "live: live",
  "live: forge range changed before execution",
  "live: forge range drifted",
  "live: target policy changed on base branch before execution",
  "live: target branch was force-pushed before execution",
  "live: merge-base changed on target branch before execution",
  "live: moved target commit could not be fetched before execution",
  "preflight: passed",
  "preflight: invariant",
  "preflight: receipt linked_issues do not match live forge state",
  "preflight: receipt lacks a valid policy_blob_oid anchor",
  "preflight: receipt does not match the forge range or item",
  "preflight: merge-base changed on target branch",
  "align: saved",
  "align: aligned",
  "align: receipt lacks a valid policy_blob_oid anchor",
  "align: target policy changed on base branch",
  "align: KeyError",
];

void test("4,000 seeded live ranges and receipts match Python (F10.18-F10.25)", (t) => {
  const ops = receiptOperations(617_68, 4000);
  const expected = python(ops, RECEIPT_CALLS);
  const seen = new Map<string, number>();
  const why = new Map<string, number>();
  let [cached, deferred] = [0, 0];
  for (const [index, op] of ops.entries()) {
    const [outcome, calls, local] = expected[index] ?? [[], [], []];
    const got = typescript(op);
    const where = `op ${index}: ${JSON.stringify(op)}`;
    if (!Array.isArray(got)) {
      assert.equal(outcome[0], "raise", `${where} deferred (${got.deferred}) where Python answers`);
      assert.deepEqual([got.calls, got.local], [op.cache ? got.calls : calls, local], where);
      deferred += 1;
      why.set(got.deferred, (why.get(got.deferred) ?? 0) + 1);
      continue;
    }
    const theirs = got[0][1] === "KeyError" ? outcome.slice(0, 2) : outcome;
    if (op.cache) {
      assert.deepEqual([got[0], got[2]], [theirs, local], where);
      cached += 1;
    } else assert.deepEqual(got, [theirs, calls, local], where);
    const key = label(op, theirs);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
  assert.deepEqual(
    LABELS.filter((key) => !seen.has(key)),
    [],
    stats,
  );
  assert.ok(deferred < ops.length * 0.05, `deferred ${deferred}: ${JSON.stringify([...why])}`);
  assert.ok(cached >= 300, `cached ${cached}`);
  t.diagnostic(`deferred ${deferred} ${JSON.stringify([...why])}; cached ${cached}; ${stats}`);
});
