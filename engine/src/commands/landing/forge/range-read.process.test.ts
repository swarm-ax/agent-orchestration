// F9: `readLandingRange` against Python's `_read_landing_range` over seeded one-call and receipt
// reads (range-read-harness.process.test.ts): the outcome, the namespace's linked issues and
// recovery, and every collaborator call must match.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { oneCall } from "../command.ts";
import { forgeRef } from "../forge-item.ts";
import {
  LandingRetry,
  PyAttributeError,
  pyDumps,
  pyJsonLoads,
  PyKeyError,
  PyOSError,
  PyTypeError,
  PyValueError,
  QueueOutcomeUnknown,
  readLandingRange,
  RecoverableError,
} from "./entry.ts";
import type { PyJson, PyObject, RangeReadPorts } from "./entry.ts";
import { operations, python } from "./range-read-harness.process.test.ts";
import type { Fake, RangeOp, Step } from "./range-read-harness.process.test.ts";

const MAKE: Readonly<Record<string, (message: string) => Error>> = {
  ValueError: (message) => new PyValueError(message),
  LandingRetry: (message) => new LandingRetry(message),
  QueueOutcomeUnknown: (message) => new QueueOutcomeUnknown(message),
  OSError: (message) => new PyOSError(message),
};

/** Python's class name for `error`, most specific first, as the oracle's `kind`. */
function kind(error: unknown): string {
  const kinds: [new (...args: never[]) => Error, string][] = [
    [QueueOutcomeUnknown, "QueueOutcomeUnknown"],
    [LandingRetry, "LandingRetry"],
    [PyOSError, "OSError"],
    [PyKeyError, "KeyError"],
    [PyTypeError, "TypeError"],
    [PyAttributeError, "AttributeError"],
    [PyValueError, "ValueError"],
  ];
  return kinds.find(([cls]) => error instanceof cls)?.[1] ?? `crash ${String(error)}`;
}

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null)) as unknown;

/** The op's fakes on the TypeScript side, recording the calls Python's fakes record. A recovery goes
 * on the record the read hands the fake, as Python's fakes set it on the `a` they are given. */
function world(op: RangeOp) {
  const calls: unknown[][] = [];
  const script = new Map<Fake, Step[]>(
    Object.entries(op.script).map(([name, steps]) => [name as Fake, [...steps]]),
  );
  const answer = (
    name: Fake,
    fallback: unknown,
    a?: Record<string, unknown>,
    read = false,
  ): unknown => {
    const entry = script.get(name)?.shift() ?? {};
    const recover = () => {
      if (entry.recovery === undefined) return;
      assert.ok(a !== undefined, `the ${name} fake takes no namespace`);
      a["_landing_recovery"] = entry.recovery;
    };
    if (entry.raise !== undefined) {
      const [cls, message] = entry.raise;
      if (read && entry.recovery !== undefined) throw new RecoverableError(message, entry.recovery);
      recover();
      throw (MAKE[cls] ?? ((text: string) => new Error(text)))(message);
    }
    recover();
    return entry.return === undefined ? fallback : entry.return;
  };
  const ports: RangeReadPorts = {
    read: (args) => {
      calls.push(["read", "read", args["adapter"], args["target"]]);
      return pyJsonLoads(JSON.stringify(answer("read", null, args, true))) as PyObject;
    },
    hasForgeRepo: (root, repo) => {
      calls.push(["has", root, repo]);
      return answer("has", true) as boolean;
    },
    oneCallState: (args) => {
      calls.push(["state", args["target"]]);
      return answer("state", ["a".repeat(40), "main", []], args) as [PyJson, PyJson, string[]];
    },
    adapterAdmission: (args, current) => {
      calls.push(["admission", current.get("head"), json(current.get("linked_issues"))]);
      answer("admission", null, args);
    },
    closingIssues: (ref, head, baseRef) => {
      calls.push(["closing", ref, head, baseRef]);
      return answer("closing", []) as string[];
    },
  };
  return { ports, calls };
}

const unset = (value: unknown): unknown => (value === undefined ? "unset" : json(value));

/** One read on the port: `[outcome, [linked issues, recovery], calls]`, or what a defer left: its
 * calls, and the namespace before and after. */
function typescript(op: RangeOp, plain: Record<string, unknown>, once: boolean) {
  const a: Record<string, unknown> = { ...plain };
  assert.equal(oneCall(a), once, JSON.stringify(op));
  const run = world(op);
  const before = json(a);
  let outcome: unknown[];
  try {
    const { item, current } = readLandingRange(run.ports, a, "co", once);
    outcome = ["ok", forgeRef(item), pyDumps(current)];
  } catch (error) {
    if (error instanceof Defer)
      return { deferred: json(run.calls) as unknown[], before, after: json(a) };
    outcome = ["raise", kind(error), error instanceof Error ? error.message : String(error)];
  }
  return json([
    outcome,
    [unset(a["_linked_issues"]), unset(a["_landing_recovery"])],
    run.calls,
  ]) as unknown[];
}

const MESSAGES = [
  "pass a canonical --target HOST/REPO-PATH#ITEM",
  "choose a checkout remote whose effective fetch URL matches the canonical forge repository",
  "PR head or target changed while reading the live range",
  "use a canonical target HOST/REPO-PATH#ITEM in the forge repository",
  "use the PR ref or a forge-confirmed linked issue with --ref",
  "use the same canonical forge item for --ref and --target",
];

void test("4,000 seeded one-call and receipt range reads match Python (F9.1-F9.10)", (t) => {
  const ops = operations(617_65, 4000);
  // Python's json.dumps output: plain JSON, read as plain objects.
  const expected = JSON.parse(python(ops)) as unknown[][];
  const seen = new Map<string, number>();
  let [parsed, deferred] = [0, 0];
  for (const [index, op] of ops.entries()) {
    const want = expected[index] ?? [];
    if (want.length === 1) continue;
    parsed += 1;
    const [plain, once, outcome, after, calls] = want as [
      Record<string, unknown>,
      boolean,
      unknown[],
      unknown,
      unknown,
    ];
    const got = typescript(op, plain, once);
    if (!Array.isArray(got)) {
      // A defer prints nothing and writes nothing (the read has no output and no writes), leaves
      // the namespace Python then reads as it was, and made only the first reads Python makes, so
      // Python's run repeats them, no other.
      const left = `op ${index} deferred after calls Python does not make: ${JSON.stringify(op)}`;
      assert.deepEqual(got.deferred, (calls as unknown[]).slice(0, got.deferred.length), left);
      assert.deepEqual(got.after, got.before, `op ${index} deferred after a namespace write`);
      deferred += 1;
      continue;
    }
    assert.deepEqual(got, [outcome, after, calls], `op ${index}: ${JSON.stringify(op)}`);
    const text = typeof outcome[2] === "string" ? outcome[2] : "";
    const message = outcome[0] === "ok" ? "ok" : (MESSAGES.find((m) => text === m) ?? "other");
    const key = `${once ? "once" : "receipt"} ${String(outcome[0])} ${String(outcome[1])} ${message}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  assert.ok(parsed >= 3000, `parsed ${parsed}`);
  assert.ok(deferred < parsed * 0.05, `deferred ${deferred}`);
  const keys = [...seen.keys()];
  for (const message of ["ok", ...MESSAGES])
    assert.ok(
      keys.some((key) => key.endsWith(` ${message}`)),
      `no op reached ${message}: ${JSON.stringify([...seen])}`,
    );
  t.diagnostic(
    `deferred ${deferred} of ${parsed}; ${JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)))}`,
  );
});
