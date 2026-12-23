// F12 and F13 against Python: `queue_status` (`land-check --status`) and
// `reconcile_merged_github_receipt`. A seeded run of 4,000 operations goes to the real Python
// functions and to the port, each in its own directory of the same temp tree, with the
// collaborators scripted the same way on both sides; every outcome, printed line, collaborator
// call, gate record and the final tree must match. D5 has no Python side: the port must close the
// PR's lineage (or print why not) exactly when Python reports the merge.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import type { MergedClosing } from "../ports.ts";
import {
  attemptPath,
  expandUser,
  githubMarkerPath,
  isDict,
  isList,
  nodeStateFiles,
  PyAttributeError,
  PyFloat,
  pyJsonLoads,
  PyKeyError,
  PyOSError,
  PyTypeError,
  PyValueError,
  receiptQueueStatus,
  reconcileMergedGithubReceipt,
} from "./entry.ts";
import type { PyJson, PyObject, StatusPorts } from "./entry.ts";
import { release, tree, untemp } from "./markers-harness.process.test.ts";
import { operations, python } from "./queue-status-harness.process.test.ts";
import type { Fake, StatusOp, Step } from "./queue-status-harness.process.test.ts";

type Args = Parameters<typeof receiptQueueStatus>[1];

function plain(value: unknown): unknown {
  if (value instanceof PyFloat) return value.value;
  if (Array.isArray(value)) return value.map(plain);
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, plain(v)]));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value ?? null;
}

const py = (value: unknown): PyJson => pyJsonLoads(JSON.stringify(value ?? null));

function thrown([name, text]: readonly [string, string]): Error {
  if (name === "ValueError") return new PyValueError(text);
  if (name === "OSError") return new PyOSError(text);
  assert.equal(name, "KeyError");
  return new PyKeyError(`'${text}'`);
}

const KINDS: readonly (readonly [string, abstract new (...args: never[]) => Error])[] = [
  ["OSError", PyOSError],
  ["KeyError", PyKeyError],
  ["TypeError", PyTypeError],
  ["AttributeError", PyAttributeError],
  ["ValueError", PyValueError],
];

/** A crash Python does not catch: only its class must match, its text is CPython's own. */
const CRASH = new Set(["TypeError", "AttributeError"]);

function raised(error: unknown): unknown[] {
  const name =
    KINDS.find(([, type]) => error instanceof type)?.[0] ?? `unexpected ${String(error)}`;
  const text = error instanceof Error ? untemp(error.message) : "*";
  return ["raise", name, CRASH.has(name) ? "*" : text];
}

const LINEAGE = "note: PR lineage not recorded (";

type World = {
  readonly ports: StatusPorts;
  readonly calls: unknown[][];
  readonly closings: MergedClosing[];
  printed: string;
};

/** The scripted collaborators, recording each call as the oracle's fakes do. */
function world(here: string, op: StatusOp, a: Args, saved: () => PyObject | null): World {
  const steps = new Map<string, Step[]>(Object.entries(op.script).map(([k, v]) => [k, [...v]]));
  const step = (name: Fake): Step => steps.get(name)?.shift() ?? {};
  const calls: unknown[][] = [];
  const record = (...entry: unknown[]) => calls.push(entry.map(plain));
  const closings: MergedClosing[] = [];
  const context = { env: { HOME: here }, cwd: here };
  const files = nodeStateFiles(here);
  const state: World = {
    calls,
    closings,
    printed: "",
    ports: {
      files,
      context,
      out: (line) => (state.printed += line + "\n"),
      locks: {
        lock: (path, work) => {
          record("lock", path);
          const { change } = step("lock");
          if (change === "receipt")
            writeFileSync(
              resolve(here, expandUser(String(a["receipt"]), context.env)),
              '{"changed": true}',
            );
          if (change === "marker")
            try {
              unlinkSync(resolve(here, githubMarkerPath(files, a, saved() ?? new Map(), context)));
            } catch {
              // Python passes over a marker it cannot remove, and so does this side.
            }
          try {
            return work();
          } finally {
            record("unlock", path);
          }
        },
        tryLock: () => assert.fail("the status reads take the blocking lock"),
      },
      forge: (args, current) => {
        const entry = step("forge");
        record("forge", "status", args["adapter"], args["target"], current);
        if (entry.defer === true) throw new Defer("the forge port defers");
        if (entry.raise !== undefined) throw thrown(entry.raise);
        return py(entry.return);
      },
      repoDir: (directory) => {
        record("repo", directory);
        return "co";
      },
      hasForgeRepo: (checkout, repo) => {
        record("has", checkout, repo);
        return (step("has").return ?? true) as boolean;
      },
      // The advice's settings are read before the status call, so its Defer comes first.
      advicePlan: () => {
        if (steps.get("advice")?.[0]?.defer === true) throw new Defer("the advice plan defers");
        return { repoDir: here };
      },
      landingAdvice: (_args, head) => {
        record("advice", head);
        return (step("advice").return ?? "") as string;
      },
      closing: {
        reviewRows: () => {
          if (op.rows === null) throw new Error("the ledger cannot be read");
          return op.rows;
        },
        recorder: { record: (closing) => void closings.push(closing) },
      },
    },
  };
  return state;
}

/** The setup Python's `prepare` runs, and the receipt it read. */
function prepare(here: string, op: StatusOp, a: Args, ports: StatusPorts): PyObject | null {
  const at = (path: string) => resolve(here, path);
  const place = (path: string, what: string) => {
    if (what === "dir") mkdirSync(path, { recursive: true });
    else writeFileSync(path, Buffer.from(what, "base64"));
  };
  for (const path of op.dirs) mkdirSync(at(path), { recursive: true });
  for (const [target, path] of op.links) symlinkSync(target, at(path));
  for (const [path, data] of op.files) place(at(path), data);
  const { files, context } = ports;
  let saved: PyObject | null = null;
  try {
    const value = files.readJson(expandUser(String(a["receipt"]), context.env));
    saved = isDict(value) ? value : null;
  } catch {
    saved = null;
  }
  const receipt = String(a["receipt"]);
  const where = {
    marker: () => githubMarkerPath(files, a, saved ?? new Map([["x", null]]), context),
    attempt: () => {
      const base = saved?.get("base_tip");
      if (saved === null || base === undefined) throw new PyKeyError("'base_tip'");
      return attemptPath(files, receipt, new Map(saved).set("base", base), context.env);
    },
  };
  for (const key of ["marker", "attempt"] as const) {
    const what = op[key];
    if (what === null) continue;
    try {
      place(at(where[key]()), what);
    } catch {
      // Python skips a placement it cannot make, and so does this side.
    }
  }
  for (const [path, mode] of op.modes) chmodSync(at(path), mode);
  return saved;
}

/** The entries of `now` that differ from `was`: `[path, before, after]`, null where absent. */
function changed(was: Record<string, string>, now: Record<string, string>) {
  const paths = [...new Set([...Object.keys(was), ...Object.keys(now)])].sort();
  return paths
    .filter((path) => was[path] !== now[path])
    .map((path) => [path, was[path] ?? null, now[path] ?? null] as const);
}

/** One operation on the port: `[outcome, stdout, calls, gate]` and its closings, or what a defer
 * left behind: its printed text, its closings and the entries it changed in the files. */
function typescript(here: string, op: StatusOp, a: Args) {
  let saved: PyObject | null = null;
  const run = world(here, op, a, () => saved);
  saved = prepare(here, op, a, run.ports);
  const before = tree(here);
  let outcome: unknown[];
  let gate: unknown[] | null = null;
  try {
    if (op.kind === "status") outcome = ["rc", receiptQueueStatus(run.ports, a)];
    else {
      const stop = reconcileMergedGithubReceipt(run.ports, a, "co");
      if (stop === null) outcome = ["none"];
      else {
        if (stop.passed === true) gate = ["passed"];
        else if (stop.recorded !== null) gate = ["hold", stop.recorded, true];
        if (stop.action !== null) run.ports.out("action: " + stop.action);
        outcome = ["rc", stop.rc];
      }
    }
  } catch (error) {
    if (error instanceof Defer)
      return {
        deferred: {
          printed: run.printed,
          closings: run.closings.length,
          changes: changed(before, tree(here)),
        },
      };
    outcome = raised(error);
  }
  const lines = run.printed.split("\n");
  const notes = lines.filter((line) => line.startsWith(LINEAGE)).length;
  const printed = lines.filter((line) => !line.startsWith(LINEAGE)).join("\n");
  return { got: [outcome, untemp(printed), run.calls, gate], closings: run.closings, notes };
}

void test("4,000 seeded --status reads and merged receipt reconciles match Python (F12, F13, D5)", (t) => {
  const parent = mkdtempSync(join(resolve(tmpdir()), "ao-queue-status-"));
  try {
    const root = join(parent, "root");
    const ops = operations(617_64, 4000);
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
    let [deferred, parsed, closed, noted] = [0, 0, 0, 0];
    const skipped = new Set<string>();
    for (const [index, op] of ops.entries()) {
      const here = join(root, `op${index}`);
      mkdirSync(here);
      const want = expected[index] as unknown[];
      if (want.length === 1) continue;
      parsed += 1;
      const result = typescript(here, op, want[0] as Args);
      if ("deferred" in result) {
        // #1646 F1: a defer leaves no line, no closing and no file change, whatever Python did,
        // but the ledger directory `attempt_marker_path` makes before the same point (Python
        // makes it too, so its run gives the same tree).
        const { printed: lines, closings, changes } = result.deferred;
        const strays = changes.filter(
          ([path, was, now]) =>
            was !== null ||
            now?.startsWith("dir ") !== true ||
            pythonTree[`./op${index}${path.slice(1)}`] !== now,
        );
        const left = `op ${index} deferred after output or writes: ${JSON.stringify(op)}`;
        assert.deepEqual([lines, closings, strays], ["", 0, []], left);
        deferred += 1;
        skipped.add(`./op${index}`);
        continue;
      }
      const [outcome, stdout, calls, gate] = want.slice(1) as [unknown[], string, unknown, unknown];
      if (outcome[0] === "raise")
        outcome[2] = CRASH.has(String(outcome[1])) ? "*" : untemp(String(outcome[2]));
      const theirs = [outcome, untemp(stdout), calls, gate];
      assert.deepEqual(result.got, theirs, `op ${index}: ${JSON.stringify(op)}`);
      // D5: one closing or one note exactly when Python reports the merge (a reconcile: once it
      // saved the merge in the receipt), and none otherwise.
      const merged =
        op.kind === "status"
          ? stdout.split("\n").some((line) => line.startsWith("action: merged at "))
          : stdout.startsWith("status: ") && !(Array.isArray(gate) && gate[0] === "hold");
      const lineage = result.closings.length + result.notes;
      assert.equal(lineage, merged ? 1 : 0, `op ${index} lineage: ${JSON.stringify(op)}`);
      closed += result.closings.length;
      noted += result.notes;
      const action = stdout.split("\n").findLast((line) => line.startsWith("action: ")) ?? "";
      const step = (action.split(";")[0] ?? "").split(", then")[0] ?? "";
      const key = `${op.kind}:${JSON.stringify(outcome.slice(0, 2))}:${step}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    // A deferred op's files stay as prepared (checked above); Python's went on.
    const ran = (entries: Record<string, string>) =>
      Object.entries(entries).filter(
        ([path]) => !skipped.has(path.split("/").slice(0, 2).join("/")),
      );
    assert.deepEqual(ran(tree(root)), ran(pythonTree));
    assert.ok(parsed >= 3000, `parsed ${parsed}`);
    assert.ok(deferred < parsed * 0.05, `deferred ${deferred}`);
    assert.ok(closed > 250 && noted > 500, `closed ${closed}, noted ${noted}`);
    t.diagnostic(
      `deferred ${deferred} of ${parsed}; closed ${closed}; noted ${noted}; ${JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)))}`,
    );
  } finally {
    release(parent);
  }
});
