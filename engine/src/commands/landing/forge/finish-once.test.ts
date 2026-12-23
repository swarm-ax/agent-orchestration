// B5f: `_finish_landing` hands one-call landing to `executeOneCall` (F14.1), and the finish and
// one-call plans defer, before any effect, on what the port cannot follow later: a ledger revision
// land-check's flow set, and the worktree advice's settings.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import type { JsonObject } from "../ports.ts";
import { world } from "./base-world-harness.process.test.ts";
import { finishLanding, recheckLedger } from "./entry.ts";
import type { AdvicePlan, FinishInput, FinishPorts } from "./entry.ts";
import { A, ADMISSION, B, dict, execute, H, PASSED, RANGE, setup } from "./once-fakes.test.ts";
import type { Run, Script } from "./once-fakes.test.ts";

const INPUTS: JsonObject = { merged_result_check: null };
const REVISION = { _landing_evidence_revision: "r1", _revalidate_ledger_decision: () => null };
const PLAN: AdvicePlan = { text: "; advice" };

/** The finish's ports: one-call landing's fakes, and `others` for each other port it touches. */
function ports(script: Script, others: Partial<FinishPorts> = {}) {
  const fakes = setup(script);
  const touched: string[] = [];
  const all = new Proxy({ ...others, oneCall: fakes.ports } as FinishPorts, {
    get: (target, key: keyof FinishPorts) => {
      if (key !== "oneCall") touched.push(key);
      return key in target ? target[key] : assert.fail(`the finish touched ${key}`);
    },
  });
  return { ...fakes, all, touched };
}

/** `_finish_landing` on a copy of `a`: what it returned or threw, and the fakes. */
function finish(a: LandArgs, script: Script = {}, input: Partial<FinishInput> = {}) {
  const run = ports(script);
  const copy = { ...a };
  const preflight = { item: { repo: "github.com/o/r", itemId: "12" }, current: dict(RANGE) };
  const full: FinishInput = {
    repo: "github.com/o/r",
    inputs: INPUTS,
    evidence: {},
    action: "land now",
    attestation: null,
    admission: ADMISSION,
    ...input,
  };
  try {
    const got = finishLanding(run.all, copy, { ...preflight, coordinates: [], saved: null }, full);
    return { ...run, got, a: copy };
  } catch (error) {
    return { ...run, got: error, a: copy };
  }
}

const seen = (run: Run | ReturnType<typeof finish>) => [
  run.got,
  run.events,
  run.lines,
  run.a,
  run.forges,
];

void test("F14.1: one-call landing runs executeOneCall on the preflight's range (B5f)", () => {
  assert.deepEqual(seen(finish(A)), seen(execute(A)));
  const queued = { ...INPUTS, enqueue: true };
  const queue = finish(A, {}, { inputs: queued });
  assert.deepEqual(seen(queue), seen(execute(A, { useQueue: true, inputs: queued })));
  assert.equal(queue.lines.at(-1), "queued");
  // Only `enqueue: true` queues, as Python's `inputs.get("enqueue") is True`.
  assert.equal(finish(A, {}, { inputs: { ...INPUTS, enqueue: 1 } }).lines.at(-1), "merged");
  const attestation = { signal: "trusted-adapter" };
  assert.deepEqual(seen(finish(A, {}, { attestation })), seen(execute(A, { attestation })));
  assert.deepEqual(finish(A).touched, []);
});

void test("a ledger revision land-check set defers before any effect (B5f)", () => {
  const once = finish({ ...A, ...REVISION });
  assert.ok(once.got instanceof Defer);
  assert.deepEqual([once.events, once.lines, once.touched], [[], [], []]);
  // F14 defers in its plan, before it reads the checkout or the receipt.
  const saved = { ...A, receipt: "r.json" };
  const run = ports({});
  const preflight = { item: { repo: "github.com/o/r", itemId: "12" }, current: dict(RANGE) };
  const input = { repo: null, inputs: INPUTS, evidence: {}, action: "land now", attestation: null };
  assert.throws(
    () =>
      finishLanding(
        run.all,
        { ...saved, ...REVISION },
        { ...preflight, coordinates: [], saved: dict({ decision: "land" }) },
        { ...input, admission: ADMISSION },
      ),
    Defer,
  );
  assert.deepEqual(run.touched, []);
  // Python's recheck revalidates only when both are set.
  for (const key of Object.keys(REVISION)) {
    const one = { ...A, [key]: REVISION[key as keyof typeof REVISION] };
    assert.deepEqual(seen(finish(one)), seen(execute(one)));
    assert.equal(recheckLedger(one), null);
    assert.equal(recheckLedger({ ...one, [key]: null }), null);
  }
  assert.throws(() => recheckLedger({ ...A, ...REVISION }), Defer);
});

void test("the merge's worktree advice is read before any effect and printed after (B5f)", () => {
  const plans: unknown[] = [];
  const advised = finish(A, {
    plan: (a: LandArgs) => (plans.push(a["ref"]), PLAN),
    advice: (_head: string, plan: AdvicePlan) => (plan === PLAN ? "; advice" : "; another plan"),
  });
  assert.deepEqual([plans, advised.lines.slice(-2)], [[A["ref"]], ["advisory: advice", "merged"]]);
  const refused = () => {
    throw new Defer("retire: auto removes worktrees after the merge");
  };
  const deferred = finish(A, { plan: refused });
  assert.ok(deferred.got instanceof Defer);
  assert.deepEqual([deferred.events, deferred.lines, deferred.a], [[], [], A]);
  // The queue prints no advice, so it reads none.
  assert.deepEqual(
    finish(A, { plan: refused }, { inputs: { ...INPUTS, enqueue: true } }).got,
    PASSED,
  );
  // A --receipt merge reads it in F14's plan, after only the checkout's base read.
  const git = world({ local: [B, H], reads: {}, fetches: {} });
  const others = {
    queue: { repoDir: (directory: string) => directory } as FinishPorts["queue"],
    git: { exec: git.exec, env: {}, clock: git.clock, gitDeadline: null },
    advicePlan: refused,
  };
  const run = ports({}, others);
  const saved = dict({ decision: "land" });
  const preflight = { item: { repo: "github.com/o/r", itemId: "12" }, current: dict(RANGE) };
  const input = { repo: null, inputs: INPUTS, evidence: {}, action: "land now", attestation: null };
  assert.throws(
    () =>
      finishLanding(
        run.all,
        { ...A, receipt: "r.json" },
        { ...preflight, coordinates: [], saved },
        { ...input, admission: ADMISSION },
      ),
    Defer,
  );
  assert.deepEqual(run.touched, ["queue", "git", "advicePlan"]);
  assert.ok(
    git.calls.every((call) => !call.includes("fetch")),
    JSON.stringify(git.calls),
  );
});
