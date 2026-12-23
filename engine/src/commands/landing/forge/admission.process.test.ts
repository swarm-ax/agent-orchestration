// F15: one-call landing's admission against Python's real `orch_landing_once`. Every entry point
// runs on seeded namespaces, arguments and fake scripts (admission-harness.process.test.ts). Both
// sides must give the same outcome (a return, a settled status or the raised class and text), the
// same namespace writes, the same fake calls with their arguments and the same printed lines. A
// deferred op left its namespace as it was, called no forge port, wrote nothing and printed nothing.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { ADMISSION_CALLS, admissionOperations } from "./admission-harness.process.test.ts";
import type { AdmissionOp, Step } from "./admission-harness.process.test.ts";
import { python } from "./base-world-harness.process.test.ts";
import {
  adapterAdmission,
  confirmAdmission,
  confirmReviewedStatus,
  githubOneCallState,
  isDict,
  LandingSettled,
  pyDumps,
  pyJsonLoads,
  PyOSError,
  PyValueError,
  removedFromQueue,
  revalidateSettled,
} from "./entry.ts";
import type { AdmissionPorts, LandingState, PyJson, PyObject } from "./entry.ts";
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
const WRITES = [
  "_landing_recovery",
  "_observed_landing",
  "_confirmed_retry_removed",
  "target",
  "adapter",
];

type Python = [Record<string, unknown>, unknown[], unknown[], unknown[][], string[]];
type Row =
  | { readonly got: unknown }
  | {
      readonly deferred: string;
      readonly calls: unknown[][];
      readonly lines: string[];
      readonly a: Record<string, unknown>;
      readonly start: Record<string, unknown>;
    };
// The ports that reach the forge: the executable adapter or GitHub.
const FORGE_CALLS = new Set(["forge", "state", "closing"]);

/** The op's fakes on the TypeScript side, recording what Python's fakes record. */
function fakes(op: AdmissionOp) {
  const calls: unknown[][] = [];
  const lines: string[] = [];
  const script = new Map(Object.entries(op.script).map(([key, steps]) => [key, [...steps]]));
  const next = (name: string): Step => script.get(name)?.shift() ?? {};
  const answer = (entry: Step): PyJson => {
    if (entry.raise === undefined) return py(entry.return);
    const [cls, message] = entry.raise;
    throw cls === "OSError" ? new PyOSError(message) : new PyValueError(message);
  };
  const ports: AdmissionPorts = {
    files: {
      readJson: (path) => {
        calls.push(["read", path]);
        return answer(next("read"));
      },
      atomicText: (path, text) => {
        calls.push(["write", path, text]);
        answer(next("write"));
      },
      unlink: () => assert.fail("no unlink"),
      exists: () => false,
      realpath: (path) => path,
      abspath: (path) => path,
      makedirs: () => undefined,
    },
    context: { env: { HOME: "/home/u" }, cwd: "/work" },
    out: (line) => lines.push(line),
    forge: (a, operation, current, options = {}) => {
      const shown = [
        a["target"] ?? null,
        headOf(current),
        options.timeout ?? null,
        options.deadline ?? null,
      ];
      calls.push(["forge", operation, ...shown]);
      return answer(next("forge"));
    },
    repoDir: (directory) => (directory === "." ? "/repo" : directory),
    validateEffect: (live) => {
      calls.push(["effect", headOf(live)]);
      answer(next("effect"));
    },
    landingState: (target, options) => {
      const shown = [
        options.retryRemoved ?? null,
        options.timeout ?? null,
        options.deadline ?? null,
      ];
      calls.push(["state", target, ...shown]);
      const entry = next("state");
      if (options.onRetryRemoved !== undefined)
        for (const id of entry.confirm ?? []) options.onRetryRemoved(py(id));
      return answer(entry) as unknown as LandingState;
    },
    closingIssues: (target, head, baseRef) => {
      calls.push(["closing", target, head, baseRef]);
      const got = answer(next("closing"));
      return got === null ? [] : (got as PyJson[]);
    },
    reviewFix: (_a, repoDir, repo, ref, base, head) =>
      "fix " + pyDumps([repoDir, repo, ref, base, head] as PyJson[]),
  };
  return { ports, calls, lines };
}

/** The entry point on the namespace Python's started from: its row, or what a defer left. */
function typescript(op: AdmissionOp, entry: Record<string, unknown>): Row {
  const { ports, calls, lines } = fakes(op);
  const a: Record<string, unknown> = { ...entry };
  if ("_approved_range" in a) a["_approved_range"] = py(a["_approved_range"]);
  const start = { ...a };
  const admission = { ledgerRealpath: op.ledger, raw: { target: op.rawTarget } };
  const reviewed = op.reviewed === null ? null : (py(op.reviewed) as PyObject);
  const state = py(op.state) as PyObject;
  const options = {
    reviewed,
    timeout: op.timeout ?? undefined,
    deadline: op.deadline ?? undefined,
  };
  const { review } = op;
  let result: unknown[];
  try {
    if (op.entry === "confirm")
      result = [
        "ok",
        confirmAdmission(ports, a, admission, op.status, py(op.head), py(op.branch), reviewed) ??
          null,
      ];
    else if (op.entry === "github")
      result = ["ok", plain(githubOneCallState(ports, a, admission, options))];
    else if (op.entry === "adapter")
      result = ["ok", adapterAdmission(ports, a, admission, state, options) ?? null];
    else if (op.entry === "removed")
      result = ["ok", removedFromQueue(a, py(op.reason), py(op.eventId))];
    else if (op.entry === "reviewed") {
      const stop = confirmReviewedStatus(ports, a, admission, {
        current: state,
        repoDir: review.repoDir,
        required: py(review.required),
        repo: review.repo,
        ref: review.ref,
        qualifying: py(review.qualifying),
        ready: review.ready.map(py),
      });
      result = ["ok", ["hold", stop.rc, [[stop.lastReason, stop.action, stop.recorded !== null]]]];
    } else result = ["ok", plain(revalidateSettled(ports, a, op.previous))];
  } catch (error) {
    if (error instanceof Defer) return { deferred: error.message, calls, lines, a, start };
    const text = error instanceof Error ? error.message : String(error);
    result = error instanceof LandingSettled ? ["settled", text] : ["raise", pyKind(error), text];
  }
  const writes = WRITES.map((key) => (key in a ? plain(a[key]) : "<unset>"));
  return { got: json([result, writes, calls, lines]) };
}

/** The text up to its first `;`, `:`, ` on ` or ` head `. */
function lead(text: unknown): string {
  const whole = String(text);
  const cuts = [";", ":", " on ", " head "]
    .map((stop) => whole.indexOf(stop))
    .filter((at) => at >= 0);
  return whole.slice(0, Math.min(whole.length, ...cuts));
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The label a row counts toward: the entry point, then its outcome. */
function label(op: AdmissionOp, outcome: unknown[]): string {
  const [kind, value, text] = outcome;
  if (kind === "settled") return `${op.entry}: settled ${String(value)}`;
  if (kind === "raise") return `${op.entry}: ${String(value)} ${lead(text)}`;
  if (Array.isArray(value) && value[0] === "hold") {
    const action = String((value[2] as unknown[][])[0]?.[1]).replace("hold landing; ", "");
    return `${op.entry}: hold ${lead(action)}`;
  }
  if (isRecord(value) && value["status"] === 0) return `${op.entry}: previous`;
  if (isRecord(value)) return `${op.entry}: ${lead(String(value["stdout"]).slice(22))}`;
  return `${op.entry}: ok`;
}

const LABELS = [
  "adapter: ok",
  "adapter: settled merged",
  "adapter: settled queued",
  "adapter: ValueError check the adapter status operation for this target",
  "adapter: ValueError forge adapter status failed",
  "adapter: ValueError forge status",
  "adapter: ValueError make the forge adapter report the queued or merged",
  "adapter: ValueError removed from the merge queue",
  "adapter: ValueError queued",
  "confirm: ok",
  "confirm: settled merged",
  "confirm: ValueError identity changed",
  "confirm: ValueError queued",
  "github: ok",
  "github: settled merged",
  "github: ValueError check GitHub access to PR status",
  "github: ValueError forge linked issues changed while checking the reviewed range",
  "github: ValueError removed from the merge queue",
  "github: ValueError the pull request is closed",
  "removed: ValueError removed from the merge queue",
  "reviewed: hold forge adapter status failed",
  "reviewed: hold forge status",
  "reviewed: hold forge status changed while checking the reviewed range",
  "reviewed: hold record a clean review for the observed range",
  "reviewed: hold removed from the merge queue",
  "reviewed: settled merged",
  "reviewed: settled queued",
  "settled: forge range changed since the recorded operation",
  "settled: forge read failed",
  "settled: previous",
  "settled: restore the canonical forge target in the recorded operation",
  "settled: run a trusted executable adapter outside the candidate checkout",
];

/** How often the paths that leave no label of their own ran. */
function facts(writes: unknown[], printed: string[]): string[] {
  const recovery = String(writes[0]);
  return [
    ...(printed.length > 0 ? ["advisory"] : []),
    ...(writes[2] === "<unset>" ? [] : ["confirmed retry"]),
    ...(recovery.startsWith('"${EDITOR') ? ["editor"] : []),
    ...(recovery.includes("--retry-removed") ? ["retry removed"] : []),
    ...(recovery.startsWith("fix ") ? ["review fix"] : []),
    ...(writes[1] === "<unset>" ? [] : ["observed"]),
  ];
}

void test("4,000 seeded one-call admissions match Python's orch_landing_once (F15)", (t) => {
  const ops = admissionOperations(617_81, 4000);
  const expected = python(ops, ADMISSION_CALLS);
  const seen = new Map<string, number>();
  const why = new Map<string, number>();
  let deferred = 0;
  for (const [index, op] of ops.entries()) {
    const [result] = expected[index] ?? [[]];
    const where = `op ${index}: ${JSON.stringify(op)}`;
    assert.equal(result[0], "ok", `${where}: ${JSON.stringify(result)}`);
    const [entry, outcome, writes, theirs, printed] = result[1] as Python;
    const got = typescript(op, entry);
    if ("deferred" in got) {
      assert.ok(
        !got.calls.some((call) => call[0] === "write" || FORGE_CALLS.has(String(call[0]))),
        `${where}: ${got.deferred}: ${JSON.stringify(got.calls)}`,
      );
      assert.deepEqual(got.a, got.start, `${where}: ${got.deferred}`);
      assert.deepEqual(
        [got.lines, got.calls],
        [[], json(theirs.slice(0, got.calls.length))],
        where,
      );
      deferred += 1;
      why.set(got.deferred, (why.get(got.deferred) ?? 0) + 1);
      continue;
    }
    assert.deepEqual(got.got, json([outcome, writes, theirs, printed]), where);
    for (const key of [label(op, outcome), ...facts(writes, printed)])
      seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
  assert.deepEqual(
    LABELS.filter((key) => !seen.has(key)),
    [],
    stats,
  );
  const rare = ["advisory", "confirmed retry", "editor", "retry removed", "review fix", "observed"];
  assert.deepEqual(
    rare.filter((key) => (seen.get(key) ?? 0) < 10),
    [],
    stats,
  );
  assert.ok(ops.length - deferred >= 3000, `compared ${ops.length - deferred}`);
  assert.ok(deferred < ops.length * 0.05, `deferred ${deferred}: ${JSON.stringify([...why])}`);
  t.diagnostic(`deferred ${deferred} ${JSON.stringify([...why])}; ${stats}`);
});
