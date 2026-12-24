// F14: `finishLanding` against Python's real `_finish_landing` and `execute_queue_or_merge` over
// seeded namespaces, preflights, policies, receipts and fake scripts (finish-harness.process.test.ts)
// on base-world-harness's scripted git. The outcome, the gate's events and whether it dropped its
// inputs, every fake call (the receipt text, the lock path, the forge and queue calls with the
// decision they carry), the printed lines, the commits the checkout ends with and, without Python's
// git cache, every git call must match. A deferred op made no effect and printed nothing.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { parseForgeItem } from "../forge-item.ts";
import type { LandingStop } from "../stop.ts";
import { python, T0, world } from "./base-world-harness.process.test.ts";
import type { Call } from "./base-world-harness.process.test.ts";
import {
  finishLanding,
  isDict,
  LandingLockUnusable,
  LandingRetry,
  PendingRequiredChecks,
  pyJsonLoads,
  PyOSError,
  PyTypeError,
  PyValueError,
  sortedDumps,
} from "./entry.ts";
import type {
  FinishPorts,
  OneCallPorts,
  PyJson,
  PyObject,
  QueueOptions,
  QueuePorts,
} from "./entry.ts";
import { FINISH_CALLS, finishOperations } from "./finish-harness.process.test.ts";
import type { FinishOp, Step } from "./finish-harness.process.test.ts";
import { pyKind } from "./range-read-harness.process.test.ts";

const py = (value: unknown): PyJson => pyJsonLoads(JSON.stringify(value ?? null));
const plain = (value: unknown): unknown =>
  value instanceof Map
    ? Object.fromEntries([...value].map(([key, item]) => [key, plain(item)]))
    : Array.isArray(value)
      ? value.map(plain)
      : value;
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null)) as unknown;
const headOf = (value: PyJson | null): PyJson =>
  isDict(value) ? (value.get("head") ?? null) : null;
const STOP: LandingStop = {
  rc: 3,
  action: "hold landing; ledger moved",
  recorded: "review",
  lastReason: "review",
};
const ERRORS: Readonly<Record<string, (message: unknown) => Error>> = {
  Pending: (message) => new PendingRequiredChecks(...(message as [string, string[]])),
  ValueError: (message) => new PyValueError(String(message)),
  OSError: (message) => new PyOSError(String(message)),
  LandingRetry: (message) => new LandingRetry(String(message)),
  Unusable: (message) => new LandingLockUnusable(String(message)),
  TypeError: (message) => new PyTypeError(String(message)),
  Defer: (message) => new Defer(String(message)),
};
const EFFECTS = new Set(["write", "github", "executable", "advice"]);
/** The oracle stubs `_execute_one_call` with `"one-call"`; the port's first use stops it here. */
class OneCall extends Error {}
const ONE_CALL = new Proxy({} as OneCallPorts, {
  get: () => {
    throw new OneCall();
  },
});
const effect = (call: readonly unknown[]): boolean =>
  EFFECTS.has(String(call[0])) || (call[0] === "forge" && call[1] !== "read");

type Python = [Record<string, unknown>, unknown[], unknown[][], boolean, unknown[][], string[]];
type Row =
  | { readonly got: unknown; readonly calls: Call[]; readonly local: string[] }
  | {
      readonly deferred: string;
      readonly fakes: unknown[][];
      readonly lines: string[];
      readonly calls: Call[];
    };

/** The gate's events for a stop, as the oracle's gate records them. */
function events(stop: LandingStop): unknown[] {
  if (stop.passed === true) return [["passed"], ["action", stop.action]];
  if (stop.lastReason !== null)
    return [["hold", stop.lastReason, stop.action, stop.recorded !== null]];
  return stop.action === null ? [] : [["action", stop.action]];
}

/** The op's fakes, recording the calls Python's fakes record. */
function fakes(op: FinishOp, model: ReturnType<typeof world>) {
  const calls: unknown[][] = [];
  const lines: string[] = [];
  const script = new Map(Object.entries(op.script).map(([name, steps]) => [name, [...steps]]));
  const answer = (name: string): unknown => {
    const entry: Step = script.get(name)?.shift() ?? {};
    if (entry.raise !== undefined) {
      const make = ERRORS[entry.raise[0]];
      assert.ok(make !== undefined, entry.raise[0]);
      throw make(entry.raise[1]);
    }
    return entry.return;
  };
  const record = (...row: unknown[]) => void calls.push(json(plain(row)) as unknown[]);
  const queue: QueuePorts = {
    files: {
      readJson: () => assert.fail("no read"),
      atomicText: (path, text) => {
        record("write", path, text);
        answer("write");
      },
      unlink: () => assert.fail("no unlink"),
      exists: () => assert.fail("no exists"),
      realpath: (path) => `/real/${path}`,
      abspath: (path) => (path.startsWith("/") ? path : assert.fail(`a relative ${path}`)),
      makedirs: () => undefined,
    },
    locks: {
      lock: (path, work) => {
        record("lock", path);
        answer("lock");
        return work();
      },
      tryLock: () => assert.fail("blocking lock only"),
    },
    context: { env: { HOME: "/home/u" }, cwd: "/work" },
    out: (line) => lines.push(line),
    forge: (operation, current, options = {}) => {
      record("forge", operation, headOf(current), options.attestation ?? null);
      if (script.get(operation)?.[0]?.mutate === true) options.beforeMutate?.();
      return py(answer(operation));
    },
    repoDir: (directory) => (directory === "." ? "repo" : directory),
    isBaseInvariant: () => assert.fail("the queue functions are faked"),
    verifyLiveRange: () => assert.fail("the queue functions are faked"),
    validateEffect: (live) => {
      record("effect", headOf(live));
      answer("effect");
    },
  };
  const options = (o: QueueOptions) =>
    [o.regime, o.mergedResultCheck, o.reviewedBase, o.repoDir, o.expectedPolicyBlob].map(
      (value) => value ?? null,
    );
  const ports: FinishPorts = {
    queue,
    git: {
      exec: model.exec,
      env: { PATH: "/usr/bin" },
      clock: model.clock,
      gitDeadline: op.gitDeadline === null ? null : T0 + op.gitDeadline,
    },
    closingIssues: (target, head, baseRef) => {
      record("closing", target, head, baseRef);
      const got = answer("closing");
      return got === undefined ? [] : (py(got) as PyJson[]);
    },
    oneCall: ONE_CALL,
    recheck: (_a, ledger) => {
      record("recheck", ledger);
      return answer("recheck") === true ? STOP : null;
    },
    advicePlan: () => ({ repoDir: "repo" }),
    landingAdvice: (_a, head) => {
      record("advice", head);
      return `; advice for ${head}`;
    },
    queueGithub: (held, _a, current, live, decision, attestation, land, o) => {
      const shown = [headOf(current), current === live, sortedDumps(decision), attestation, land];
      record("github", ...shown, ...options(o));
      held.out("queued by github");
      o.beforeMutate?.();
      const got = answer("github");
      return typeof got === "string" ? got : "";
    },
    queueExecutable: (held, _a, current, saved, decision, attestation, o) => {
      record(
        "executable",
        headOf(current),
        sortedDumps(saved),
        sortedDumps(decision),
        attestation,
        ...options(o),
      );
      held.out("queued by the adapter");
      o.beforeMutate?.();
      const got = answer("executable");
      return typeof got === "string" ? got : "queued; run the status command above";
    },
  };
  return { ports, calls, lines };
}

/** The port on the namespace Python's finish started from: its row, or what a defer left. */
function typescript(op: FinishOp, entry: Record<string, unknown>): Row {
  const model = world(op.world);
  const { ports, calls, lines } = fakes(op, model);
  const item = parseForgeItem(op.target) ?? assert.fail(op.target);
  const preflight = {
    item,
    current: py(op.current) as PyObject,
    coordinates: op.coordinates.map(([key, value]) => [key, py(value)] as const),
    saved: op.saved === null ? null : (py(op.saved) as PyObject),
  };
  const input = {
    repo: op.repo,
    inputs: op.inputs,
    evidence: op.evidence,
    action: op.action,
    attestation: op.attestation,
    admission: { ledgerRealpath: "/real/ledger.jsonl", raw: entry },
  };
  let row: unknown[];
  try {
    const stop = finishLanding(ports, { ...entry }, preflight, input);
    row = [["rc", stop.rc], events(stop), stop.withoutInputs === true, calls, lines];
  } catch (error) {
    if (error instanceof Defer)
      return { deferred: error.message, fakes: calls, lines, calls: json(model.calls) as Call[] };
    const text = error instanceof Error ? error.message : String(error);
    const outcome = error instanceof OneCall ? ["rc", "one-call"] : ["raise", pyKind(error), text];
    row = [outcome, [], false, calls, lines];
  }
  return { got: json(row), calls: json(model.calls) as Call[], local: [...model.local].sort() };
}

/** The text up to its first `;`, `,` or ` on `, without the action's suffix. */
function lead(text: string): string {
  const cuts = [";", ",", " on "].map((cut) => text.indexOf(cut)).filter((at) => at >= 0);
  return text.slice(0, Math.min(text.length, ...cuts)).replace("land later", "");
}

/** The label a row counts toward: the pass's step, the hold's reason and text, or the crash. */
function label(outcome: unknown[], gate: unknown[][]): string {
  if (outcome[0] === "raise") return `raise ${String(outcome[1])}`;
  const last = gate.at(-1) ?? [];
  if (last[0] === "action") return `passed: ${lead(String(last[1]))}`;
  return `${String(last[1])}: ${lead(String(last[2]).replace("hold landing; ", ""))}`;
}

const LABELS = [
  "passed: merged",
  "passed: queued",
  "passed: receipt confirms queued",
  "passed: pass the receipt to land-check --receipt FILE --operation merge",
  "passed: pass the receipt to land-check --receipt FILE --operation queue or merge",
  "passed: pass the receipt to the repository's landing process",
  "passed: pass the receipt to the repository's landing process for queue admission and status",
  "checks-pending: wait for required checks",
  "receipt-or-forge: already queued",
  "receipt-or-forge: forge range changed before execution",
  "receipt-or-forge: queue confirmation requires a merge queue",
  "receipt-or-forge: receipt does not match current policy or evidence",
  "receipt-or-forge: receipt lacks a valid policy_blob_oid anchor",
  "receipt-or-forge: identity changed",
  "receipt-or-forge: merge refused",
  "receipt-or-forge: GitHub is busy",
  "receipt-or-forge: forge read failed",
  "receipt-or-forge: target policy changed",
  "receipt-or-forge: merge-base changed",
  "receipt-unwritable: landing lock x is unusable (busy)",
  "receipt-unwritable: make the landing receipt path writable",
  "review: ledger moved",
  "raise TypeError",
  "raise KeyError",
];

void test("4,000 seeded landing finishes match Python's _finish_landing (F14)", (t) => {
  const ops = finishOperations(617_70, 4000);
  const expected = python(ops, FINISH_CALLS);
  const seen = new Map<string, number>();
  const why = new Map<string, number>();
  let [cached, deferred] = [0, 0];
  for (const [index, op] of ops.entries()) {
    const [result, calls, local] = expected[index] ?? [[], [], []];
    const where = `op ${index}: ${JSON.stringify(op)}`;
    assert.equal(result[0], "ok", `${where}: ${JSON.stringify(result)}`);
    const [entry, outcome, gate, dropped, theirs, printed] = result[1] as Python;
    const got = typescript(op, entry);
    if ("deferred" in got) {
      assert.ok(!got.fakes.some(effect), `${where}: ${JSON.stringify(got.fakes)}`);
      assert.deepEqual([got.lines, got.fakes], [[], theirs.slice(0, got.fakes.length)], where);
      if (!op.cache) assert.deepEqual(got.calls, calls.slice(0, got.calls.length), where);
      deferred += 1;
      why.set(got.deferred, (why.get(got.deferred) ?? 0) + 1);
      continue;
    }
    assert.deepEqual(got.got, json([outcome, gate, dropped, theirs, printed]), where);
    assert.deepEqual(got.local, local, where);
    if (op.cache) cached += 1;
    else assert.deepEqual(got.calls, calls, where);
    const key = label(outcome, gate);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
  assert.deepEqual(
    LABELS.filter((key) => !seen.has(key)),
    [],
    stats,
  );
  assert.ok(ops.length - deferred >= 3000, `compared ${ops.length - deferred}`);
  assert.ok(deferred < ops.length * 0.05, `deferred ${deferred}: ${JSON.stringify([...why])}`);
  t.diagnostic(`deferred ${deferred} ${JSON.stringify([...why])}; cached ${cached}; ${stats}`);
});

// G3 (point 5): the finish's direct queue or merge call defers. An executable's call ran, so the
// port holds as Python's failed call does (`orch_landing_base.run_executable_adapter`,
// orch_landing_base.py:642) on a fixed detail; GitHub's direct queue past its mutation as its
// unknown outcome. GitHub's direct merge refuses before any mutation, so its Defer stays.
const UNREAD = "failed: the outcome could not be read";
const direct = (call: readonly unknown[]): boolean =>
  call[0] === "forge" && (call[1] === "merge" || call[1] === "queue");

void test("G3: a Defer in the finish's direct queue or merge holds as Python's failed call does", (t) => {
  const pairs = finishOperations(617_75, 12000).map((op) => {
    const github = op.argv.includes("--adapter=github");
    const real = (operation: string): Step => ({
      raise: github
        ? operation === "merge"
          ? ["ValueError", "GitHub direct merge cannot condition on the target tip"]
          : ["QueueOutcomeUnknown", `GitHub enqueuePullRequest ${UNREAD}`]
        : ["LandingRetry", `forge adapter ${operation} ${UNREAD}`],
    });
    const port = (operation: string): Step => ({
      raise: ["Defer", "a reason only Python decides"],
      ...(github && operation === "queue" ? { mutate: true as const } : {}),
    });
    const script = (step: (operation: string) => Step) => ({
      merge: [step("merge")],
      queue: [step("queue")],
    });
    return {
      github,
      oracle: { ...op, script: { ...op.script, ...script(real) } },
      ts: { ...op, script: { ...op.script, ...script(port) } },
    };
  });
  const expected = python(
    pairs.map(({ oracle }) => oracle),
    FINISH_CALLS,
  );
  const seen = new Map<string, number>();
  const count = (key: string) => seen.set(key, (seen.get(key) ?? 0) + 1);
  let deferred = 0;
  for (const [index, { github, ts }] of pairs.entries()) {
    const [result, calls, local] = expected[index] ?? [[], [], []];
    const where = `op ${index}: ${JSON.stringify(ts)}`;
    assert.equal(result[0], "ok", `${where}: ${JSON.stringify(result)}`);
    const [entry, outcome, gate, dropped, theirs, printed] = result[1] as Python;
    const got = typescript(ts, entry);
    const adapter = github ? "github" : "executable";
    if ("deferred" in got) {
      // Before any effect; GitHub's direct merge defers in its call, which is the last one.
      const at = got.fakes.findIndex(direct);
      assert.ok(at < 0 || (github && got.fakes[at]?.[1] === "merge"), where);
      const before = at < 0 ? got.fakes : got.fakes.slice(0, at);
      assert.ok(!before.some(effect) && (at < 0 || at === got.fakes.length - 1), where);
      assert.deepEqual([got.lines, got.fakes], [[], theirs.slice(0, got.fakes.length)], where);
      if (at < 0) deferred += 1;
      count(at < 0 ? "the port's own Defer" : `${adapter} merge deferred`);
      continue;
    }
    assert.deepEqual(got.got, json([outcome, gate, dropped, theirs, printed]), where);
    assert.deepEqual(got.local, local, where);
    if (!ts.cache) assert.deepEqual(got.calls, calls, where);
    const at = theirs.findIndex(direct);
    const text = JSON.stringify(gate);
    if (at < 0 || !text.includes(UNREAD)) {
      count(`${adapter} not held`);
      continue;
    }
    // Nothing reaches an adapter or writes after the call.
    assert.ok(!theirs.slice(at + 1).some(effect), where);
    count(`${adapter} ${String(theirs[at]?.[1])} held`);
  }
  const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
  t.diagnostic(`compared ${pairs.length}, deferred ${deferred}; ${stats}`);
  for (const key of [
    "executable merge held",
    "executable queue held",
    "github queue held",
    "github merge deferred",
  ])
    assert.ok((seen.get(key) ?? 0) >= 30, `${key}: ${stats}`);
  assert.ok(pairs.length - deferred >= 3000, `compared ${pairs.length - deferred}`);
  assert.ok(deferred < pairs.length * 0.05, `deferred ${deferred}`);
});
