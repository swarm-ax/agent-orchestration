// F11 against Python: `queue_with_github`, `queue_with_executable` and `_recover_queue_status`.
// A seeded run of 4,000 operations goes to the real Python functions and to the port, each in its
// own directory of an identical temp tree, with the collaborators scripted the same way on both
// sides; every outcome, printed line, collaborator call and the final tree must match.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import {
  attemptPath,
  FailedRequiredChecks,
  githubMarkerPath,
  isDict,
  isList,
  LandingRetry,
  nodeStateFiles,
  PendingRequiredChecks,
  PyFloat,
  pyJsonLoads,
  PyKeyError,
  PyOSError,
  PyTypeError,
  PyValueError,
  QueueOutcomeUnknown,
  queueWithExecutable,
  queueWithGithub,
  recoverQueueStatus,
  UnknownRequiredChecks,
} from "./entry.ts";
import type { PyJson, PyObject, QueuePorts } from "./entry.ts";
import { release, tree, untemp } from "./markers-harness.process.test.ts";
import { prepare, python } from "./queue-receipt-harness.process.test.ts";
import type { Fake, QueueOp, Script, Step } from "./queue-receipt-harness.process.test.ts";
import { operations } from "./queue-receipt-ops.process.test.ts";

/** Any value as plain JSON, so both sides' records compare structurally. */
function plain(value: unknown): unknown {
  if (value instanceof PyFloat) return value.value;
  if (Array.isArray(value)) return value.map(plain);
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, plain(v)]));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value ?? null;
}

const py = (value: unknown): PyJson => pyJsonLoads(JSON.stringify(value ?? null));
const dict = (text: string): PyObject => {
  const value = pyJsonLoads(text);
  assert.ok(isDict(value), text);
  return value;
};

class Hold extends Error {}

function thrown([name, text]: readonly [string, string]): Error {
  if (name === "LandingRetry") return new LandingRetry(text);
  if (name === "QueueOutcomeUnknown") return new QueueOutcomeUnknown(text);
  if (name === "UnknownRequiredChecks") return new UnknownRequiredChecks(text);
  if (name === "ValueError") return new PyValueError(text);
  if (name === "OSError") return new PyOSError(text);
  if (name === "Defer") return new Defer(text);
  assert.equal(name, "Hold");
  return new Hold(text);
}

const KINDS: readonly (readonly [string, abstract new (...args: never[]) => Error])[] = [
  ["Hold", Hold],
  ["PendingRequiredChecks", PendingRequiredChecks],
  ["FailedRequiredChecks", FailedRequiredChecks],
  ["LandingRetry", LandingRetry],
  ["QueueOutcomeUnknown", QueueOutcomeUnknown],
  ["UnknownRequiredChecks", UnknownRequiredChecks],
  ["OSError", PyOSError],
  ["KeyError", PyKeyError],
  ["TypeError", PyTypeError],
  ["ValueError", PyValueError],
];

function raised(error: unknown): unknown[] {
  const name =
    KINDS.find(([, type]) => error instanceof type)?.[0] ?? `unexpected ${String(error)}`;
  return ["raise", name, error instanceof Error ? untemp(error.message) : "*"];
}

const shownItem = (item: { readonly repo: string; readonly itemId: string } | undefined) =>
  item ? [item.repo, item.itemId] : null;

/** The scripted collaborators, recording each call as the oracle's fakes do. */
function fakes(here: string, script: Script, calls: unknown[][], out: (line: string) => void) {
  const steps = new Map<string, Step[]>(Object.entries(script).map(([k, v]) => [k, [...v]]));
  const step = (name: Fake): Step => steps.get(name)?.shift() ?? {};
  const fail = (entry: Step) => {
    if (entry.raise !== undefined) throw thrown(entry.raise);
  };
  const record = (...entry: unknown[]) => calls.push(entry.map(plain));
  const ports: QueuePorts = {
    files: nodeStateFiles(here),
    locks: {
      lock: (path, work) => {
        record("lock", path);
        try {
          return work();
        } finally {
          record("unlock", path);
        }
      },
      tryLock: () => assert.fail("queue receipts take the blocking lock"),
    },
    context: { env: { HOME: here }, cwd: here },
    out,
    forge: (operation, current, options = {}) => {
      const entry = step("forge");
      record("forge", operation, current, {
        attestation: options.attestation ?? null,
        recover_queue: options.recoverQueue ?? false,
        pending_checks: [...(options.pendingChecks ?? [])],
        merge_queue_checks: options.mergeQueueChecks ?? null,
        verify_base: options.verifyBase !== undefined,
        before_mutate: options.beforeMutate !== undefined,
      });
      if (entry.verify !== undefined)
        options.verifyBase?.(py(entry.verify[0]), py(entry.verify[1]));
      if (entry.mutate === true) options.beforeMutate?.();
      fail(entry);
      return py(entry.return);
    },
    repoDir: (directory) => {
      record("repo", directory);
      return `default:${directory}`;
    },
    isBaseInvariant: (check) => {
      record("invariant", {
        repo_dir: check.repoDir,
        old_tip: check.oldTip,
        new_tip: check.newTip,
        head: check.head,
        reviewed_base: check.reviewedBase,
        expected_policy_blob: check.expectedPolicyBlob,
        live_policy_blob: check.livePolicyBlob,
        item: shownItem(check.item),
        adapter: check.adapter,
      });
      const [ok, reason] = (step("invariant").return ?? [true, ""]) as [boolean, string];
      return [ok, reason];
    },
    verifyLiveRange: (repoDir, current, live, check) => {
      record("range", repoDir, current, live, {
        reviewed_base: check.reviewedBase,
        use_queue: true,
        merged_result_check: check.mergedResultCheck,
        adapter: check.adapter,
        item: shownItem(check.item),
        expected_policy_blob: check.expectedPolicyBlob,
        retry_exc: "LandingRetry",
      });
      const entry = step("range");
      fail(entry);
      const value = entry.return === undefined ? live : py(entry.return);
      assert.ok(isDict(value), "the generator reads only dicts");
      return value;
    },
    validateEffect: (live) => {
      record("validate", live);
      fail(step("validate"));
    },
  };
  const before = () => {
    record("before");
    fail(step("before"));
  };
  return { ports, before };
}

/** A Defer's operation: whether its directory stayed as the port found it, that directory, and the
 * calls the port made before it. */
interface Deferred {
  readonly intact: boolean;
  readonly prepared: Record<string, string>;
  readonly calls: unknown[][];
}

/** One operation on the port: `[outcome, stdout, calls]`, or its Defer. */
function typescript(
  here: string,
  op: QueueOp,
  a: Parameters<typeof queueWithGithub>[1],
): unknown[] | Deferred {
  const calls: unknown[][] = [];
  let printed = "";
  const { ports, before } = fakes(here, op.script, calls, (line) => (printed += line + "\n"));
  const current = dict(op.current);
  const receipt = String(a["receipt"]);
  prepare(here, op, {
    marker: () => githubMarkerPath(ports.files, a, current, ports.context),
    attempt: () => attemptPath(ports.files, receipt, current, ports.context.env),
  });
  const prepared = tree(here);
  const o = op.options;
  const options = {
    regime: o.regime,
    mergedResultCheck: py(o.merged),
    reviewedBase: py(o.reviewed),
    repoDir: o.repoDir,
    expectedPolicyBlob: py(o.blob),
    beforeMutate: o.before ? before : undefined,
  };
  let outcome: unknown[];
  try {
    const [live, decision, attestation] = [dict(op.live), dict(op.decision), py(op.attestation)];
    const value =
      op.kind === "github"
        ? queueWithGithub(ports, a, current, live, decision, attestation, op.land, options)
        : op.kind === "executable"
          ? queueWithExecutable(
              ports,
              a,
              current,
              pyJsonLoads(op.saved),
              decision,
              attestation,
              options,
            )
          : recoverQueueStatus(ports, a, current, op.confirmation as string | null);
    outcome = ["ok", value];
  } catch (error) {
    if (error instanceof Defer) {
      const ledger = () => dirname(githubMarkerPath(ports.files, a, current, ports.context));
      const intact = untouched(here, prepared, op.kind === "github" ? ledger : null);
      return { intact, prepared, calls };
    }
    outcome = raised(error);
  }
  return [outcome, printed, calls];
}

/** Whether a Defer left `here` as `prepare` made it. A GitHub queue makes the ledger's directory
 * before it reads the marker, as Python's does, so that directory is all its Defer may add: Python's
 * only caller holds the target lock beside the ledger first, so in a real run it already exists. */
function untouched(
  here: string,
  prepared: Record<string, string>,
  ledger: (() => string) | null,
): boolean {
  const now = tree(here);
  if (!Object.entries(prepared).every(([path, entry]) => now[path] === entry)) return false;
  const added = Object.keys(now).filter((path) => !(path in prepared));
  if (added.length === 0) return true;
  if (ledger === null) return false;
  const directory = `./${relative(realpathSync(here), ledger())}`;
  return added.every(
    (path) =>
      (now[path] ?? "").startsWith("dir ") &&
      (directory === path || directory.startsWith(`${path}/`)),
  );
}

/** What the port may read past Python's failed unlink of a removed attempt: the live range. */
const READS = new Set(["forge read", "repo", "invariant", "range", "validate"]);
const kindOf = (call: unknown): string => {
  const [name, operation] = call as unknown[];
  return name === "forge" ? `forge ${String(operation)}` : String(name);
};

/** Whether Python raised at the unlink of an attempt its status recovery found removed: the error
 * names the attempt, and the status read is the last call inside the lock. */
function unremovable(theirs: unknown[]): boolean {
  const [outcome, , calls] = theirs as [unknown[], string, unknown[]];
  return (
    outcome[0] === "raise" &&
    String(outcome[2]).includes(".queue-") &&
    calls.length > 1 &&
    kindOf(calls[calls.length - 2]) === "forge status"
  );
}

/** The port's calls without the live range it read before that failed unlink, which must be all it
 * added. */
function withoutReads(ours: unknown[], calls: unknown[]): unknown[] {
  const cut = calls.length - 1;
  const extra = ours.slice(cut, cut + ours.length - calls.length);
  assert.ok(
    extra.every((call) => READS.has(kindOf(call))),
    JSON.stringify(extra),
  );
  return [...ours.slice(0, cut), ...ours.slice(cut + extra.length)];
}

/** The OS error texts the port names; it defers only another platform's errno. */
const KNOWN = [
  "Permission denied",
  "File exists",
  "Is a directory",
  "No such file",
  "Not a directory",
];

void test("4,000 seeded queue receipt operations match Python's outcomes, output, calls and tree (F11)", (t) => {
  const parent = mkdtempSync(join(resolve(tmpdir()), "ao-queue-receipt-"));
  try {
    const root = join(parent, "root");
    const ops = operations(617_97, 4000);
    const fresh = () => {
      release(root);
      mkdirSync(root);
    };
    fresh();
    const printed = pyJsonLoads(python(ops, root));
    const expected = isList(printed) ? printed.map(plain) : [];
    const pythonTree = tree(root);
    fresh();
    const seen = new Map<string, number>();
    let [deferred, parsed, unlinked, kept] = [0, 0, 0, 0];
    const skipped = new Set<string>();
    for (const [index, op] of ops.entries()) {
      const here = join(root, `op${index}`);
      mkdirSync(here);
      const want = expected[index] as unknown[];
      if (want.length === 1) continue;
      parsed += 1;
      const got = typescript(here, op, want[0] as Parameters<typeof queueWithGithub>[1]);
      const theirs = want.slice(1);
      if (!Array.isArray(got)) {
        // A Defer leaves its directory as it found it; Python's goes in its own way, so neither
        // side's copy of it is compared.
        assert.ok(got.intact, `op ${index} deferred and changed its directory`);
        // Python raises a known error past the calls the port made before its Defer, or at the
        // unlink of a removed attempt, before the live read the port defers in; Python's rerun
        // raises it again.
        const known = KNOWN.some((text) => JSON.stringify(theirs[0]).includes(text));
        const pythonCalls = theirs[2] as unknown[];
        const past =
          got.calls.length < pythonCalls.length &&
          got.calls.every((call, at) => kindOf(call) === kindOf(pythonCalls[at]));
        assert.ok(
          !known || past || unremovable(theirs),
          `op ${index} deferred: ${JSON.stringify(op)}`,
        );
        // Python went on to change what the port's Defer kept, such as a removed attempt.
        const moved = Object.entries(got.prepared).some(
          ([path, entry]) => pythonTree[`./op${index}${path.slice(1)}`] !== entry,
        );
        if (moved) kept += 1;
        skipped.add(`./op${index}`);
        deferred += 1;
        continue;
      }
      const outcome = theirs[0] as unknown[];
      if (outcome[0] === "raise") outcome[2] = untemp(String(outcome[2]));
      if (unremovable(theirs) && got.length === 3) {
        got[2] = withoutReads(got[2] as unknown[], theirs[2] as unknown[]);
        unlinked += 1;
      }
      assert.deepEqual(got, theirs, `op ${index}: ${JSON.stringify(op)}`);
      const shown = outcome[0] === "ok" ? String(outcome[1]).split(";")[0] : String(outcome[1]);
      const key = `${op.kind}:${String(outcome[0])}:${shown ?? ""}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    const compared = (entries: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(entries).filter(([path]) => !skipped.has(path.split("/", 2).join("/"))),
      );
    assert.deepEqual(compared(tree(root)), compared(pythonTree));
    assert.ok(parsed >= 3000, `parsed ${parsed}`);
    assert.ok(deferred < parsed * 0.05, `deferred ${deferred}`);
    assert.ok(kept >= 10, `kept ${kept}`);
    assert.ok(unlinked >= 10, `unlinked ${unlinked}`);
    t.diagnostic(
      `deferred ${deferred} of ${parsed}, kept ${kept}, unlinked ${unlinked}; ${JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)))}`,
    );
    for (const key of [
      "github:ok:queued",
      "github:ok:merged",
      "github:raise:ValueError",
      "github:raise:UnknownRequiredChecks",
      "github:raise:LandingRetry",
      "github:raise:PendingRequiredChecks",
      "github:raise:OSError",
      "github:raise:Hold",
      "github:raise:KeyError",
      "executable:ok:queued",
      "executable:ok:merged",
      "executable:raise:LandingRetry",
      "executable:raise:ValueError",
      "executable:raise:OSError",
      "executable:raise:KeyError",
      "executable:raise:FailedRequiredChecks",
      "recover:ok:pending,false",
      "recover:raise:ValueError",
    ])
      assert.ok(seen.has(key), key);
  } finally {
    release(parent);
  }
});

// G3 (points 3 and 4): Python's real unknown outcome where the port's queue call defers past the
// GitHub marker or the executable attempt file, whose text is fixed. Python's row, output, calls and
// tree are the port's, so the file stays byte for byte and nothing follows the call.
const UNREAD = "failed: the outcome could not be read";
const INSIDE = new Set(["invariant", "before", "unlock"]);

/** `op` whose queue call raises `raise`, past GitHub's marker. */
function queueRaises(op: QueueOp, raise: readonly [string, string]): QueueOp | null {
  const forge = [...(op.script.forge ?? [])];
  const last = forge.at(-1);
  // A receipt Python cannot decode defers before the queue call (the test above has those).
  const undecodable = op.files.some(([, data]) =>
    ["{", "\uFFFD"].includes(Buffer.from(data, "base64").toString()),
  );
  if (op.kind === "recover" || last === undefined || undecodable) return null;
  if (op.kind === "github" && last.mutate === undefined) return null;
  const { return: _return, raise: _raise, ...kept } = last;
  forge[forge.length - 1] = { ...kept, ...(op.kind === "github" ? { mutate: true } : {}), raise };
  return { ...op, script: { ...op.script, forge } };
}

void test("G3: a Defer in the queue call past its marker or attempt file holds as Python's unknown outcome does", (t) => {
  const parent = mkdtempSync(join(resolve(tmpdir()), "ao-queue-g3-"));
  try {
    const root = join(parent, "root");
    const fresh = () => {
      release(root);
      mkdirSync(root);
    };
    const pairs = operations(617_33, 9000).flatMap((op) => {
      const lead = op.kind === "github" ? "GitHub enqueuePullRequest" : "forge adapter queue";
      const oracle = queueRaises(op, ["QueueOutcomeUnknown", `${lead} ${UNREAD}`]);
      const ts = queueRaises(op, ["Defer", "a reason only Python decides"]);
      return oracle === null || ts === null ? [] : [{ oracle, ts }];
    });
    fresh();
    const printed = pyJsonLoads(
      python(
        pairs.map(({ oracle }) => oracle),
        root,
      ),
    );
    const expected = isList(printed) ? printed.map(plain) : [];
    const pythonTree = tree(root);
    fresh();
    const seen = new Map<string, number>();
    const skipped = new Set<string>();
    let [parsed, deferred] = [0, 0];
    for (const [index, { ts }] of pairs.entries()) {
      const here = join(root, `op${index}`);
      mkdirSync(here);
      const want = expected[index] as unknown[];
      if (want.length === 1) continue;
      parsed += 1;
      const label = `op ${index}: ${JSON.stringify(ts)}`;
      const got = typescript(here, ts, want[0] as Parameters<typeof queueWithGithub>[1]);
      if (!Array.isArray(got)) {
        // The port's own Defer before the queue call: its directory as it found it.
        assert.ok(got.intact, label);
        assert.ok(!got.calls.some((call) => kindOf(call) === "forge queue"), label);
        skipped.add(`./op${index}`);
        deferred += 1;
        continue;
      }
      const theirs = want.slice(1);
      const outcome = theirs[0] as unknown[];
      if (outcome[0] === "raise") outcome[2] = untemp(String(outcome[2]));
      // The live range the port reads before a removed attempt's failed unlink (as above).
      if (unremovable(theirs)) got[2] = withoutReads(got[2] as unknown[], theirs[2] as unknown[]);
      assert.deepEqual(got, theirs, label);
      const calls = got[2] as unknown[];
      const at = calls.findIndex((call) => kindOf(call) === "forge queue");
      if (at < 0 || !String(outcome[2]).includes(UNREAD)) {
        seen.set(`${ts.kind} not held`, (seen.get(`${ts.kind} not held`) ?? 0) + 1);
        continue;
      }
      // No adapter call or write follows the queue call (GitHub's base check and ledger recheck
      // run inside it, before its marker), and its marker or attempt file stays.
      assert.ok(
        calls.slice(at + 1).every((call) => INSIDE.has(kindOf(call))),
        label,
      );
      const kept = Object.values(tree(here)).some((entry) => {
        const text = entry.startsWith("file ")
          ? Buffer.from(entry.split(" ")[2] ?? "", "hex").toString()
          : "";
        return ts.kind === "github" ? text.includes('"state": "pending"') : text === "queue\n";
      });
      assert.ok(kept, label);
      seen.set(`${ts.kind} held`, (seen.get(`${ts.kind} held`) ?? 0) + 1);
    }
    const compared = (entries: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(entries).filter(([path]) => !skipped.has(path.split("/", 2).join("/"))),
      );
    // Byte for byte: every file both sides left, the markers and attempt files with them.
    assert.deepEqual(compared(tree(root)), compared(pythonTree));
    const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
    t.diagnostic(`compared ${parsed}, deferred ${deferred}; ${stats}`);
    for (const kind of ["github", "executable"])
      assert.ok((seen.get(`${kind} held`) ?? 0) >= 200, `${kind} held: ${stats}`);
    assert.ok(parsed >= 3000, `parsed ${parsed}`);
    assert.ok(deferred < parsed * 0.05, `deferred ${deferred}`);
  } finally {
    release(parent);
  }
});
