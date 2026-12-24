// G3 (#617, before B7a): once a queue or merge call has written its marker or attempt file, a
// Defer raised inside the call holds as Python's queue-outcome-unknown path does. The marker stays
// byte for byte, the reason is declared, and no adapter call or write follows.
// mutation-defers.process.test.ts checks the same points against Python.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import type { LandingStop } from "../stop.ts";
import {
  attemptPath,
  githubMarkerPath,
  LandingRetry,
  nodeStateFiles,
  PyValueError,
  QueueOutcomeUnknown,
  queueWithExecutable,
  queueWithGithub,
} from "./entry.ts";
import type { ForgeCallOptions, PyJson, PyObject, QueuePorts } from "./entry.ts";
import { decision, finish, SAVED } from "./finish-fakes.test.ts";
import { release } from "./markers-harness.process.test.ts";
import { A, dict, execute, GITHUB, RANGE } from "./once-fakes.test.ts";
import type { Run } from "./once-fakes.test.ts";

const LATER = new Defer("a reason only Python decides");
// `orch_landing_once.attempt_once`: what Python's next run says of the pending marker left here.
const UNFINISHED =
  "queue outcome unknown: a previous attempt for this head did not finish; verify queue status before retrying";
const NOT_ADMITTED = dict({ status: "not admitted" });

/** The hold `_execute_one_call` returns for a QueueOutcomeUnknown with `detail`. */
const unknown = (detail: string): LandingStop => ({
  rc: 3,
  action: "hold landing; " + detail,
  recorded: "receipt-or-forge",
  lastReason: "receipt-or-forge",
  withoutInputs: true,
  recovery: "orch.py land-check --retry",
});

/** The one-call run held on `detail` past its marker: the pending marker is the only write, none is
 * removed, and nothing follows both the marker and the call that deferred. */
function stopped(run: Run, detail: string, label: string): void {
  assert.deepEqual(run.got, unknown(detail), label);
  assert.deepEqual(run.declared, [LATER.message], label);
  const writes = run.events.filter((event) => event[0] === "write");
  assert.equal(writes.length, 1, label);
  assert.ok(String(writes[0]?.[2]).includes('"state": "pending"'), label);
  assert.ok(!run.events.some((event) => event[0] === "unlink"), label);
  const mutation = run.events.findIndex(
    (event) => event[0] === "forge" && (event[1] === "queue" || event[1] === "merge"),
  );
  assert.ok(mutation >= 0, label);
  const marker = run.events.findIndex((event) => event[0] === "write");
  assert.deepEqual(run.events.slice(Math.max(mutation, marker) + 1), [], label);
}

void test("G3.1: a Defer in the queue or merge call past the pending marker holds as Python's next run does", () => {
  const rows: [string, LandArgs, boolean][] = [
    ["executable merge", A, false],
    ["executable queue", A, true],
    ["GitHub queue", GITHUB, true],
  ];
  for (const [label, a, useQueue] of rows) {
    const run = execute(
      a,
      { useQueue },
      {
        forge: (operation: string, _a: LandArgs, options: ForgeCallOptions) => {
          if (operation === "status") return NOT_ADMITTED;
          if (operation === "queue" || operation === "merge") {
            options.beforeMutate?.();
            throw LATER;
          }
          return dict(RANGE);
        },
      },
    );
    stopped(run, UNFINISHED, label);
  }
  // Before GitHub's marker the call has no effect, so its Defer stays.
  const early = execute(
    GITHUB,
    { useQueue: true },
    {
      forge: (operation: string) => {
        if (operation === "queue") throw LATER;
        return dict(RANGE);
      },
    },
  );
  assert.equal(early.got, LATER);
  assert.ok(!early.events.some((event) => event[0] === "write"));
});

void test("G3.2: a Defer in the status check after an unknown outcome keeps Python's detail", () => {
  let statuses = 0;
  const run = execute(
    A,
    { useQueue: true },
    {
      forge: (operation: string) => {
        if (operation === "queue") throw new QueueOutcomeUnknown("enqueue timed out");
        if (operation === "status") {
          if (++statuses === 1) return NOT_ADMITTED;
          throw LATER;
        }
        return dict(RANGE);
      },
    },
  );
  assert.deepEqual(run.got, unknown("enqueue timed out; queue outcome unknown"));
  assert.deepEqual(run.declared, [LATER.message]);
  assert.ok(!run.events.some((event) => event[0] === "unlink"));
});

type Forge = (operation: string, current: PyObject | null, options: ForgeCallOptions) => PyJson;

/** The queue receipt's ports on a temporary directory, with the calls and declared reasons. */
function receiptWorld(forge: Forge) {
  const dir = mkdtempSync(join(resolve(tmpdir()), "ao-g3-unit-"));
  const calls: string[] = [];
  const declared: string[] = [];
  const ports: QueuePorts = {
    files: nodeStateFiles(dir),
    locks: { lock: (_path, work) => work(), tryLock: () => assert.fail("blocking lock only") },
    context: { env: { HOME: dir }, cwd: dir },
    out: () => undefined,
    forge: (operation, current, options = {}) => {
      calls.push(operation);
      return forge(operation, current, options);
    },
    repoDir: (directory) => `default:${directory}`,
    isBaseInvariant: () => [true, ""],
    verifyLiveRange: (_repo, _current, live) => live as PyObject,
    validateEffect: () => undefined,
    declared: (reason) => void declared.push(reason),
  };
  return { dir, ports, calls, declared };
}

const HEAD = "a".repeat(40);
const current = (): PyObject =>
  new Map<string, PyJson>([
    ["target", "github.com/o/r#12"],
    ["base_ref", "main"],
    ["head", HEAD],
    ["base", "c".repeat(40)],
  ]);
const receiptArgs = (adapter: string): LandArgs => ({
  ref: "github.com/o/r#12",
  risk: "low",
  adapter,
  target: "github.com/o/r#12",
  receipt: "receipt.json",
  ledger: "led/ledger.jsonl",
});
const LAND = new Map<string, PyJson>([["decision", "land"]]);

/** What a GitHub queue receipt raised with `fail` thrown past (or before) its marker, the marker's
 * bytes then and now, and the forge calls. */
function github(fail: () => never, marked: boolean) {
  const a = receiptArgs("github");
  let written = null as string | null;
  const world = receiptWorld((_operation, _current, options) => {
    if (marked) {
      options.beforeMutate?.();
      written = readFileSync(
        githubMarkerPath(world.ports.files, a, current(), world.ports.context),
        "utf8",
      );
    }
    return fail();
  });
  try {
    let got: unknown;
    try {
      got = queueWithGithub(world.ports, a, current(), current(), LAND, null, null);
    } catch (error) {
      got = error;
    }
    const path = githubMarkerPath(world.ports.files, a, current(), world.ports.context);
    const left = existsSync(path) ? readFileSync(path, "utf8") : null;
    return { got, written, left, calls: world.calls, declared: world.declared };
  } finally {
    release(world.dir);
  }
}

void test("G3.3: a Defer in GitHub's queue past the pending marker keeps it and names the unknown outcome", () => {
  const lead = "GitHub enqueuePullRequest failed: the outcome could not be read";
  const real = github(() => {
    throw new QueueOutcomeUnknown(lead);
  }, true);
  const deferred = github(() => {
    throw LATER;
  }, true);
  assert.ok(real.got instanceof PyValueError && deferred.got instanceof PyValueError);
  assert.equal(deferred.got.message, real.got.message);
  assert.ok(deferred.got.message.startsWith(`${lead}; queue outcome unknown; run `));
  assert.ok(deferred.written !== null && deferred.written.includes('"state": "pending"'));
  assert.equal(deferred.left, deferred.written);
  assert.deepEqual([deferred.calls, deferred.declared], [["queue"], [LATER.message]]);
  // Before the marker the queue had no effect, so its Defer stays.
  const early = github(() => {
    throw LATER;
  }, false);
  assert.deepEqual([early.got, early.left, early.declared], [LATER, null, []]);
});

/** What an executable queue receipt raised with `fail` thrown by the adapter's queue, or by its
 * read when `atRead`, the attempt file left and the forge calls. */
function executable(fail: () => never, atRead = false) {
  const a = receiptArgs("/opt/adapter");
  const world = receiptWorld((operation) => {
    if (operation === "read") return atRead ? fail() : current();
    return fail();
  });
  try {
    writeFileSync(join(world.dir, "receipt.json"), "{}");
    let got: unknown;
    try {
      got = queueWithExecutable(world.ports, a, current(), new Map(), LAND, null);
    } catch (error) {
      got = error;
    }
    const path = attemptPath(world.ports.files, "receipt.json", current(), world.ports.context.env);
    const left = existsSync(path) ? readFileSync(path, "utf8") : null;
    return { got, left, calls: world.calls, declared: world.declared };
  } finally {
    release(world.dir);
  }
}

void test("G3.4: a Defer in an executable queue past its attempt file keeps it and names the unknown outcome", () => {
  const lead = "forge adapter queue failed: the outcome could not be read";
  const real = executable(() => {
    throw new QueueOutcomeUnknown(lead);
  });
  const deferred = executable(() => {
    throw LATER;
  });
  assert.ok(real.got instanceof PyValueError && deferred.got instanceof PyValueError);
  assert.equal(deferred.got.message, real.got.message);
  assert.ok(deferred.got.message.startsWith(`${lead}; queue outcome unknown; run `));
  assert.deepEqual(
    [deferred.left, deferred.calls, deferred.declared],
    ["queue\n", ["read", "queue"], [LATER.message]],
  );
  // At the read, before the attempt file, the Defer stays.
  const early = executable(() => {
    throw LATER;
  }, true);
  assert.deepEqual([early.got, early.left, early.declared], [LATER, null, []]);
});

void test("G3.5: a Defer in an executable merge holds as Python's failed merge does; GitHub's direct merge defers", () => {
  const merge = (fail: () => never, a: LandArgs = SAVED) =>
    finish(
      a,
      decision(),
      {},
      {
        forge: (operation: string) => (operation === "merge" ? fail() : dict(RANGE)),
      },
    );
  // `orch_landing_base.run_executable_adapter` (orch_landing_base.py:642) raises
  // `LandingRetry(f"forge adapter {operation} failed: {detail}")` for a merge; the detail is fixed.
  const text = "forge adapter merge failed: the outcome could not be read";
  const real = merge(() => {
    throw new LandingRetry(text);
  });
  const deferred = merge(() => {
    throw LATER;
  });
  assert.deepEqual(deferred.got, real.got);
  assert.equal(
    (deferred.got as { action: string }).action,
    `hold landing; ${text}; retry with orch.py land-check --retry`,
  );
  assert.deepEqual(
    deferred.events.filter((event) => event[0] === "declared"),
    [["declared", LATER.message]],
  );
  const mutation = deferred.events.findIndex(
    (event) => event[0] === "forge" && event[1] === "merge",
  );
  assert.deepEqual(
    deferred.events.slice(mutation + 1).filter((event) => event[0] !== "declared"),
    [],
  );
  // GitHub's direct merge never mutates, so its Defer stays.
  const direct = merge(
    () => {
      throw LATER;
    },
    { ...SAVED, adapter: "github" },
  );
  assert.equal(direct.got, LATER);
});

void test("G3.6: a Defer in GitHub's direct queue past its mutation holds as its unknown outcome does", () => {
  const QUEUE: LandArgs = { ...SAVED, adapter: "github", operation: "queue" };
  const queue = (fail: () => never, mutate = true) =>
    finish(
      QUEUE,
      decision(),
      {},
      {
        forge: (operation: string, _current: PyObject | null, options: ForgeCallOptions) => {
          if (operation !== "queue") return dict(RANGE);
          if (mutate) options.beforeMutate?.();
          return fail();
        },
      },
    );
  const real = queue(() => {
    throw new QueueOutcomeUnknown(
      "GitHub enqueuePullRequest failed: the outcome could not be read",
    );
  });
  const deferred = queue(() => {
    throw LATER;
  });
  assert.deepEqual(deferred.got, real.got);
  assert.deepEqual(
    deferred.events.filter((event) => event[0] === "declared"),
    [["declared", LATER.message]],
  );
  const mutation = deferred.events.findIndex(
    (event) => event[0] === "forge" && event[1] === "queue",
  );
  assert.ok(mutation >= 0);
  assert.deepEqual(
    deferred.events.slice(mutation + 1).filter((event) => event[0] !== "declared"),
    [],
  );
  // Before GitHub's mutation its call has no effect, so the Defer stays.
  const early = queue(() => {
    throw LATER;
  }, false);
  assert.equal(early.got, LATER);
});
