// F15.12-F15.20: `executeOneCall` against Python's real `_execute_one_call`. It runs over seeded
// namespaces, ranges, policies, environments and fake scripts (once-harness.process.test.ts) on
// base-world-harness's scripted git and clock. Both sides must match on:
// - the outcome, the gate's events and whether it dropped its inputs;
// - the namespace writes and every fake call (lock polls, sleeps, markers, forge calls);
// - the printed lines, the commits the checkout ends with and, without Python's git cache, every
//   git call.
// A deferred op left its namespace as it was, made no fake or git call and printed nothing.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import type { LandingStop } from "../stop.ts";
import { python, T0, world } from "./base-world-harness.process.test.ts";
import type { Call } from "./base-world-harness.process.test.ts";
import {
  executeOneCall,
  isDict,
  LandingLockUnusable,
  LandingRetry,
  LandingSettled,
  PendingRequiredChecks,
  pyJsonLoads,
  PyAttributeError,
  pyDumps,
  PyFileNotFoundError,
  PyKeyError,
  PyOSError,
  PyTypeError,
  PyValueError,
  QueueOutcomeUnknown,
  UnknownRequiredChecks,
} from "./entry.ts";
import type { LandingState, OneCallPorts, PyJson, PyObject } from "./entry.ts";
import { ONCE_CALLS, onceOperations } from "./once-harness.process.test.ts";
import type { OnceOp, Step } from "./once-harness.process.test.ts";
import { RARE_NAME, UNICODE_CHECKS } from "./unicode-checks-harness.process.test.ts";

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
const WRITES = [
  "_landing_recovery",
  "_observed_landing",
  "_confirmed_retry_removed",
  "retry_removed",
  "_linked_issues",
  "target",
  "adapter",
];
const ERRORS: Readonly<Record<string, (message: unknown) => Error>> = {
  Pending: (message) => new PendingRequiredChecks(...(message as [string, string[]])),
  Unknown: (message) => new UnknownRequiredChecks(...(message as [string, string | null])),
  ValueError: (message) => new PyValueError(String(message)),
  LandingRetry: (message) => new LandingRetry(String(message)),
  QueueOutcomeUnknown: (message) => new QueueOutcomeUnknown(String(message)),
  OSError: (message) => new PyOSError(String(message)),
  FileNotFound: (message) => new PyFileNotFoundError(String(message)),
  TypeError: (message) => new PyTypeError(String(message)),
};

/** The defers that can only come after the reads: git output Python's text pipe cannot decode
 * (local-git.ts) and a required check's name whose printability Python's Unicode version decides
 * (forge-text.ts). The call's own defers all come before its first call. */
const UNSTABLE = "Python's Unicode version decides whether this text is printable";
const RESIDUAL = new Set([
  "Python's text pipe raises UnicodeDecodeError on this git output",
  UNSTABLE,
]);
const EFFECTS = new Set(["write", "unlink", "advice"]);
const effect = (call: readonly unknown[]): boolean => EFFECTS.has(String(call[0]));

/** Python's class name for an error that leaves `_execute_one_call`; the world's hang is Python's
 * `RuntimeError`. */
function kind(error: unknown): string {
  const kinds: [new (...args: never[]) => Error, string][] = [
    [PyOSError, "OSError"],
    [PyKeyError, "KeyError"],
    [PyTypeError, "TypeError"],
    [PyAttributeError, "AttributeError"],
    [PyValueError, "ValueError"],
    [Error, "RuntimeError"],
  ];
  return kinds.find(([cls]) => error instanceof cls)?.[1] ?? `crash ${String(error)}`;
}

/** The gate's events for a stop, as the oracle's gate records them. */
const events = (stop: LandingStop): unknown[] =>
  stop.passed === true ? [["passed"]] : [["hold", stop.lastReason, stop.action, true]];

type Python = [
  Record<string, unknown>,
  unknown[],
  unknown[][],
  boolean,
  unknown[],
  unknown[][],
  string[],
];
type Row =
  | { readonly got: unknown; readonly calls: Call[]; readonly local: string[] }
  | {
      readonly deferred: string;
      readonly fakes: unknown[][];
      /** Whether a queue or merge got past its base check and before-mutate hook. */
      readonly mutated: boolean;
      readonly lines: string[];
      readonly calls: Call[];
      readonly a: Record<string, unknown>;
      readonly start: Record<string, unknown>;
    };

/** The op's fakes on the TypeScript side, recording what Python's fakes record, on the world's clock
 * that their sleeps move. */
function fakes(op: OnceOp, model: ReturnType<typeof world>) {
  const calls: unknown[][] = [];
  const lines: string[] = [];
  const forged = { mutated: false };
  const now = model.clock;
  const script = new Map(Object.entries(op.script).map(([name, steps]) => [name, [...steps]]));
  const next = (name: string): Step => {
    const steps = script.get(name) ?? [];
    return (steps.length > 1 ? steps.shift() : steps[0]) ?? {};
  };
  const answer = (entry: Step): PyJson => {
    if (entry.raise === undefined) return py(entry.return);
    const make = ERRORS[entry.raise[0]];
    assert.ok(make !== undefined, entry.raise[0]);
    throw make(entry.raise[1]);
  };
  const record = (...row: unknown[]) => void calls.push(json(plain(row)) as unknown[]);
  const clock = {
    monotonic: now,
    sleep: (seconds: number) => {
      record("sleep", seconds);
      model.advance(seconds);
    },
  };
  const take = (path: string): boolean => {
    record("lock", path);
    const got = next("lock").return;
    if (got === "unusable")
      throw new LandingLockUnusable(
        `landing lock ${path} is unusable (Device or resource busy); make it a regular 0600 file you own in a writable directory, then retry`,
      );
    return got !== "busy";
  };
  const ports: OneCallPorts = {
    files: {
      readJson: (path) => {
        record("read", path);
        return answer(next(path.includes("/land-attempt.") ? "marker" : "admission"));
      },
      atomicText: (path, text) => {
        record("write", path, text);
        answer(next("write"));
      },
      unlink: (path) => {
        record("unlink", path);
        answer(next("unlink"));
      },
      exists: () => assert.fail("no exists"),
      realpath: (path) => `/real/${path}`,
      abspath: (path) => (path.startsWith("/") ? path : assert.fail(`a relative ${path}`)),
      makedirs: (path) => record("makedirs", path),
    },
    context: { env: { HOME: "/home/u", ...op.env }, cwd: "/work" },
    out: (line) => lines.push(line),
    forge: (_a, operation, current, options = {}) => {
      const shown = [
        options.attestation ?? null,
        options.timeout ?? null,
        options.deadline ?? null,
        options.recoverQueue ?? null,
        options.verifyBase !== undefined,
        options.mergeQueueChecks ?? null,
        options.pendingChecks ?? null,
        options.beforeMutate !== undefined,
      ];
      record("forge", operation, headOf(current), ...shown);
      const entry = next(operation === "read" || operation === "status" ? operation : "mutate");
      if ((operation === "queue" || operation === "merge") && entry.early !== true) {
        if (options.verifyBase !== undefined && entry.verify !== undefined)
          options.verifyBase(py(entry.verify[0]), py(entry.verify[1]));
        options.beforeMutate?.();
      }
      if (operation === "queue" || operation === "merge") forged.mutated = true;
      return answer(entry);
    },
    repoDir: (directory) => (directory === "." ? "repo" : directory),
    validateEffect: (live) => {
      record("effect", headOf(live));
      answer(next("effect"));
    },
    landingState: (target, options) => {
      const shown = [
        options.retryRemoved ?? null,
        options.timeout ?? null,
        options.deadline ?? null,
      ];
      record("state", target, ...shown);
      const entry = next("state");
      if (options.onRetryRemoved !== undefined)
        for (const id of entry.confirm ?? []) options.onRetryRemoved(py(id));
      return answer(entry) as unknown as LandingState;
    },
    closingIssues: (target, head, baseRef) => {
      record("closing", target, head, baseRef);
      const got = answer(next("closing"));
      return got === null ? [] : (got as PyJson[]);
    },
    reviewFix: (_a, repoDir, repo, ref, base, head) =>
      "fix " + pyDumps([repoDir, repo, ref, base, head] as PyJson[]),
    locks: {
      lock: (path, work) => {
        while (!take(path)) clock.sleep(0.05);
        return work();
      },
      tryLock: (path, work) => (take(path) ? { value: work() } : undefined),
    },
    clock,
    git: {
      exec: model.exec,
      env: { PATH: "/usr/bin" },
      clock: now,
      gitDeadline: op.gitDeadline === null ? null : T0 + op.gitDeadline,
    },
    recheck: (_a, ledger, deadline) => {
      record("recheck", ledger, deadline ?? null);
      return answer(next("recheck")) === true ? STOP : null;
    },
    advicePlan: () => ({ repoDir: "repo" }),
    landingAdvice: (_a, head) => {
      record("advice", head);
      return `; advice for ${head}`;
    },
  };
  return { ports, calls, lines, forged };
}

/** The port on the namespace Python's call started from: its row, or what a defer left. */
function typescript(op: OnceOp, entry: Record<string, unknown>): Row {
  const model = world(op.world);
  const { ports, calls, lines, forged } = fakes(op, model);
  const a: Record<string, unknown> = { ...entry };
  const start = { ...a };
  const input = {
    current: py(op.current) as PyObject,
    useQueue: op.useQueue,
    attestation: op.attestation,
    inputs: op.inputs,
    admission: { ledgerRealpath: op.ledger, raw: { target: op.rawTarget } },
  };
  let row: unknown[];
  try {
    const stop = executeOneCall(ports, a, input);
    row = [["rc", stop.rc], events(stop), stop.withoutInputs === true];
    // The hold names `a._landing_recovery` as its retry when it is text.
    const recovery = a["_landing_recovery"];
    if (stop.withoutInputs === true && stop.lastReason !== "receipt-unwritable")
      assert.equal(
        stop.recovery,
        typeof recovery === "string" && recovery !== "" ? recovery : undefined,
      );
  } catch (error) {
    if (error instanceof Defer)
      return {
        deferred: error.message,
        fakes: calls,
        mutated: forged.mutated,
        lines,
        calls: model.calls,
        a,
        start,
      };
    const text = error instanceof Error ? error.message : String(error);
    const outcome =
      error instanceof LandingSettled ? ["settled", text] : ["raise", kind(error), text];
    row = [outcome, [], false];
  }
  const writes = WRITES.map((key) => (key in a ? plain(a[key]) : "<unset>"));
  return {
    got: json([...row, writes, calls, lines]),
    calls: json(model.calls) as Call[],
    local: [...model.local].sort(),
  };
}

/** The text up to its first `;`, `,`, `(`, `:`, ` /`, ` on ` or ` head `. */
function lead(text: string): string {
  const cuts = [";", ",", "(", ":", " /", " on ", " head "];
  const at = cuts.map((cut) => text.indexOf(cut)).filter((index) => index >= 0);
  return text.slice(0, Math.min(text.length, ...at)).trim();
}

/** The label a row counts toward: the pass, the hold's reason and text, the settled status or the
 * crash. */
function label(outcome: unknown[], gate: unknown[][]): string {
  if (outcome[0] === "settled") return `settled ${String(outcome[1])}`;
  if (outcome[0] === "raise") return `raise ${String(outcome[1])}`;
  const last = gate.at(-1) ?? [];
  if (last[0] === "passed") return "passed";
  return `${String(last[1])}: ${lead(String(last[2]).replace("hold landing; ", ""))}`;
}

/** The paths that leave no label of their own. */
function facts(calls: unknown[][], printed: string[], gate: unknown[][]): string[] {
  const names = calls.map((call) => String(call[0]));
  const count = (name: string) => names.filter((each) => each === name).length;
  const text = gate.at(-1)?.[2];
  const action = typeof text === "string" ? text : "";
  return [
    ...(count("sleep") > 0 ? ["slept"] : []),
    ...(count("lock") > 1 ? ["lock again"] : []),
    ...(count("unlink") > 0 ? ["marker cleared"] : []),
    ...(printed.some((line) => line.startsWith("advisory: advice")) ? ["advice"] : []),
    ...(printed.some((line) => line.startsWith("advisory: restore"))
      ? ["admission unwritable"]
      : []),
    ...(action.includes("; status check: ") ? ["status check"] : []),
    ...(calls.some((call) => call[0] === "forge" && call[5] !== null) ? ["deadline"] : []),
    ...(calls.some((call) => call[0] === "forge" && call[7] === true) ? ["base check"] : []),
  ];
}

const LABELS = [
  "passed",
  "settled merged",
  "settled queued",
  "checks-pending: wait for required checks",
  "receipt-or-forge: GitHub is busy",
  "receipt-or-forge: adapter queue timed out",
  "receipt-or-forge: check GitHub access to PR status",
  "receipt-or-forge: forge adapter status failed",
  "receipt-or-forge: forge linked issues changed while checking the reviewed range",
  "receipt-or-forge: forge range changed before execution",
  "receipt-or-forge: forge range or linked issues changed before execution",
  "receipt-or-forge: forge read failed",
  "receipt-or-forge: forge status",
  "receipt-or-forge: identity changed",
  "receipt-or-forge: merge refused",
  "receipt-or-forge: merge-base changed",
  "receipt-or-forge: merged",
  "receipt-or-forge: moved target commit could not be fetched before execution",
  "receipt-or-forge: queue outcome unknown",
  "receipt-or-forge: queued",
  "receipt-or-forge: removed from the merge queue",
  "receipt-or-forge: required checks failed",
  "receipt-or-forge: required checks unknown",
  "receipt-or-forge: target branch was force-pushed before execution",
  "receipt-or-forge: target policy blob could not be verified before execution",
  "receipt-or-forge: target policy changed",
  "receipt-unwritable: landing lock",
  "review: ledger moved",
  "raise OSError",
  "raise TypeError",
];
const RARE = [
  "slept",
  "lock again",
  "marker cleared",
  "advice",
  "admission unwritable",
  "status check",
  "deadline",
  "base check",
];

type Compared =
  | {
      readonly deferred: string;
      /** The fake calls the defer came after, whether it came after a fake or git call, and whether
       * Python went on to remove a marker. */
      readonly fakes: unknown[][];
      readonly after: boolean;
      readonly kept: boolean;
    }
  | { readonly keys: string[] };

/** `op` against Python's row: what a defer left, or the labels a matching row counts toward. */
function compare(
  op: OnceOp,
  index: number,
  row: [unknown[], Call[], string[]] | undefined,
): Compared {
  const [result, calls, local] = row ?? [[], [], []];
  const where = `op ${index}: ${JSON.stringify(op)}`;
  assert.equal(result[0], "ok", `${where}: ${JSON.stringify(result)}`);
  const [entry, outcome, gate, dropped, writes, theirs, printed] = result[1] as Python;
  const got = typescript(op, entry);
  if ("deferred" in got) {
    const reason = `${where}: ${got.deferred}`;
    assert.deepEqual([got.lines, got.a], [[], got.start], reason);
    const after = got.fakes.length > 0 || got.calls.length > 0;
    if (after) {
      // Only a port's own defer may come after the reads, and never after an effect.
      assert.ok(RESIDUAL.has(got.deferred), `${reason}: ${JSON.stringify(got.fakes)}`);
      assert.ok(!got.mutated && !got.fakes.some(effect), `${reason}: ${JSON.stringify(got.fakes)}`);
      assert.deepEqual(got.fakes, theirs.slice(0, got.fakes.length), reason);
      const git = json(got.calls) as Call[];
      if (!op.cache) assert.deepEqual(git, calls.slice(0, git.length), reason);
    }
    const kept = after && theirs.some((call) => call[0] === "unlink");
    return { deferred: got.deferred, fakes: got.fakes, after, kept };
  }
  assert.deepEqual(got.got, json([outcome, gate, dropped, writes, theirs, printed]), where);
  assert.deepEqual(got.local, local, where);
  if (!op.cache) assert.deepEqual(got.calls, calls, where);
  return { keys: [label(outcome, gate), ...facts(theirs, printed, gate)] };
}

void test("4,000 seeded one-call executions match Python's _execute_one_call (F15.12-F15.20)", (t) => {
  const ops = onceOperations(617_82, 4000);
  const expected = python(ops, ONCE_CALLS);
  const seen = new Map<string, number>();
  const why = new Map<string, number>();
  let [cached, deferred, residual, kept] = [0, 0, 0, 0];
  for (const [index, op] of ops.entries()) {
    const got = compare(op, index, expected[index]);
    if ("deferred" in got) {
      if (got.after) residual += 1;
      // Python went on to remove the marker this defer keeps.
      if (got.kept) kept += 1;
      deferred += 1;
      why.set(got.deferred, (why.get(got.deferred) ?? 0) + 1);
      continue;
    }
    if (op.cache) cached += 1;
    for (const key of got.keys) seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
  assert.deepEqual(
    LABELS.filter((key) => !seen.has(key)),
    [],
    stats,
  );
  assert.deepEqual(
    RARE.filter((key) => (seen.get(key) ?? 0) < 10),
    [],
    stats,
  );
  assert.ok(kept >= 10, `marker kept ${kept}`);
  assert.ok(ops.length - deferred >= 3800, `compared ${ops.length - deferred}`);
  assert.ok(deferred < ops.length * 0.05, `deferred ${deferred}: ${JSON.stringify([...why])}`);
  t.diagnostic(
    `deferred ${deferred} (after reads ${residual}, marker kept ${kept}) ${JSON.stringify([...why])}; cached ${cached}; ${stats}`,
  );
});

/** `op` with every live read reporting `checks`, queued (`enqueue`) or merged. */
function withChecks(op: OnceOp, checks: unknown, queue: boolean): OnceOp {
  const read = (op.script.read ?? []).map((entry): Step => {
    const value = entry.return;
    if (typeof value !== "object" || value === null) return entry;
    return { return: { ...value, checks } };
  });
  const { enqueue: _enqueue, ...inputs } = op.inputs;
  return {
    ...op,
    useQueue: queue,
    inputs: queue ? { ...inputs, enqueue: true } : inputs,
    script: { ...op.script, read },
  };
}
const ADAPTER_CALLS = new Set(["forge", "state", "closing"]);
const github = (op: OnceOp): boolean => op.argv.includes("--adapter=github");

// #1737 R1: an executable adapter queued with a pending required check named Сборка deferred after
// its read and status, which Python then repeated on its way to a checks-pending hold.
void test("non-ASCII required checks defer before any adapter call or match Python, queued or merged (#1737 R1)", (t) => {
  const cases = onceOperations(617_1737, 800).flatMap((op, index) => {
    const tag = index % UNICODE_CHECKS.length;
    const checks = UNICODE_CHECKS[tag];
    const rare = JSON.stringify(checks).includes(RARE_NAME);
    return [true, false].map((queue) => ({ op: withChecks(op, checks, queue), queue, rare, tag }));
  });
  const expected = python(
    cases.map(({ op }) => op),
    ONCE_CALLS,
  );
  const seen = new Map<string, number>();
  const residual = new Map<string, number>();
  let before = 0;
  for (const [index, { op, queue, rare, tag }] of cases.entries()) {
    const got = compare(op, index, expected[index]);
    const where = `${github(op) ? "github" : "executable"} ${queue ? "queue" : "merge"}`;
    if ("deferred" in got) {
      if (!got.after) before += 1;
      const calls = got.fakes.filter((call) => ADAPTER_CALLS.has(String(call[0])));
      // Of the names, only the rare one's queue may defer after the reads, past which it calls
      // nothing; git output Python cannot decode may too (compare checks both).
      if (got.after && got.deferred === UNSTABLE) {
        assert.ok(rare && queue, `op ${index}: ${got.deferred}`);
        const shown = calls.map((call) =>
          call[0] === "forge" ? String(call[1]) : String(call[0]),
        );
        const key = `${where}: ${shown.join(", ")}`;
        residual.set(key, (residual.get(key) ?? 0) + 1);
      }
      continue;
    }
    const key = `${where} ${tag} ${got.keys[0] ?? ""}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
  // The reviewer's case holds for Сборка as Python does, on either adapter; every list is compared.
  const cyrillic = UNICODE_CHECKS.findIndex(
    (checks) => JSON.stringify(checks) === '[{"name":"Сборка","status":"pending","required":true}]',
  );
  for (const where of ["executable queue", "github queue"])
    assert.ok(
      (seen.get(`${where} ${cyrillic} checks-pending: wait for required checks`) ?? 0) > 0,
      stats,
    );
  for (const where of ["executable queue", "github queue", "executable merge", "github merge"])
    for (const tag of UNICODE_CHECKS.keys())
      assert.ok(
        [...seen.keys()].some((key) => key.startsWith(`${where} ${tag} `)),
        `${where} ${tag}: ${stats}`,
      );
  const late = [...residual.values()].reduce((sum, count) => sum + count, 0);
  assert.ok(late > 0, "the rare name never reached the required checks");
  assert.ok(late < cases.length * 0.05, `deferred after the reads ${late}`);
  t.diagnostic(
    `deferred before any call ${before}, after the reads ${late} of ${cases.length}: ${JSON.stringify([...residual])}; ${stats}`,
  );
});
