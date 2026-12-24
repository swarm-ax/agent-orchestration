// `orch_landing_once._execute_one_call` rows on fakes: the attempt under the target's landing lock,
// its markers and admission file, the forge's mutation and the holds. once-wait.test.ts has the
// --wait-checks loop; once.process.test.ts compares the rest with Python.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { admissionPath, receiptPreflight } from "../args.ts";
import { landCheckCommand } from "../command.ts";
import type { LandArgs } from "../command.ts";
import type { LandingStop } from "../stop.ts";
import {
  attemptMarkerPath,
  LandingLockUnusable,
  LandingSettled,
  PyOSError,
  PyValueError,
  QueueOutcomeUnknown,
  sortedDumps,
  targetLockPath,
  UnknownRequiredChecks,
} from "./entry.ts";
import type { ForgeCallOptions, PyJson } from "./entry.ts";
import {
  A,
  ADMISSION,
  dict,
  execute,
  GITHUB,
  H,
  ISSUES,
  LEDGER,
  N,
  PASSED,
  RANGE,
  REF,
  setup,
} from "./once-fakes.test.ts";
import type { Run } from "./once-fakes.test.ts";
import type { PyObject } from "./py-json.ts";

const files = setup().ports.files;
const LOCK = targetLockPath(files, LEDGER, REF);
const marker = (a: LandArgs, operation: string) =>
  attemptMarkerPath(files, LEDGER, [a["adapter"] as PyJson, REF, "main", H, operation]);
const record = (state: string, operation: string, retry: PyJson = null) =>
  sortedDumps(
    dict({ state, target: REF, base_ref: "main", head: H, operation, retry_removed: retry }),
  ) + "\n";
const SAVED = [
  "write",
  admissionPath(A, ADMISSION.ledgerRealpath),
  `{"head": "${H}", "base_ref": "main"}\n`,
];
const CHECK =
  "check the adapter status operation for this target; it must report not admitted, pending, merged or removed";
/** The hold `_execute_one_call`'s `except ValueError` returns. */
const held = (reason: string, detail: string, recovery?: string): LandingStop => ({
  rc: 3,
  action: "hold landing; " + detail,
  recorded: reason,
  lastReason: reason,
  withoutInputs: true,
  ...(recovery === undefined ? {} : { recovery }),
});
const queueOptions = (run: Run): ForgeCallOptions => {
  const forge = run.forges.find(([operation]) => operation === "queue");
  assert.ok(forge !== undefined);
  return forge[1];
};

void test("O1: an executable merge reads, checks, marks pending, merges and saves the admission", () => {
  const run = execute(A);
  assert.deepEqual(run.got, PASSED);
  const pending = marker(A, "merge");
  assert.deepEqual(run.events, [
    ["lock", LOCK],
    ["forge", "read", null],
    ["forge", "status", H],
    ["recheck", LEDGER, null],
    ["effect", H],
    ["read", pending],
    ["write", pending, record("pending", "merge")],
    ["forge", "merge", H],
    ["write", pending, record("admitted", "merge")],
    SAVED,
  ]);
  assert.deepEqual(run.lines, [`advisory: advice for ${H}`, "merged"]);
  assert.equal(run.a["_confirmed_retry_removed"], null);
});

void test("O2: a GitHub queue checks GitHub's state and marks pending just before the mutation", () => {
  const run = execute(
    GITHUB,
    { useQueue: true },
    {
      forge: (operation: string, _a: LandArgs, options: ForgeCallOptions) => {
        if (operation === "queue") options.beforeMutate?.();
        return dict(RANGE);
      },
    },
  );
  assert.deepEqual(run.got, PASSED);
  const pending = marker(GITHUB, "queue");
  assert.deepEqual(
    run.events.map((event) => event.slice(0, 3)),
    [
      ["lock", LOCK],
      ["state", REF, null],
      ["forge", "read", null],
      ["recheck", LEDGER, null],
      ["effect", H],
      ["read", pending],
      ["forge", "queue", H],
      ["recheck", LEDGER, null],
      ["write", pending, record("pending", "queue")],
      ["write", pending, record("admitted", "queue")],
      SAVED,
    ],
  );
  const options = queueOptions(run);
  assert.equal(options.mergeQueueChecks, "auto");
  assert.equal(options.recoverQueue, true);
  assert.deepEqual(options.pendingChecks, []);
  assert.equal(typeof options.verifyBase, "function");
  assert.deepEqual(run.lines, ["queued"]);
});

void test("O3: a settled GitHub state marks the attempt admitted and passes LandingSettled on", () => {
  const run = execute(GITHUB, {}, { state: () => [H, "main", "merged", ISSUES] });
  assert.ok(run.got instanceof LandingSettled);
  assert.equal(run.got.status, "merged");
  const admitted = ["write", marker(GITHUB, "merge"), record("admitted", "merge")];
  assert.deepEqual(run.events.slice(-2), [SAVED, admitted]);
});

void test("O4: a moved GitHub range holds with the retry that rereads it", () => {
  const run = execute(GITHUB, {}, { state: () => [N, "main", "open", ISSUES] });
  const detail = "forge range or linked issues changed before execution";
  const retry = landCheckCommand(GITHUB, [], ["head", "base"]);
  assert.deepEqual(run.got, held("receipt-or-forge", detail, retry));
  assert.equal(run.a["_landing_recovery"], retry);
  assert.ok(!run.events.some((event) => event[0] === "forge"));
});

void test("O5: a ledger recheck hold before execution ends the call with that hold", () => {
  const stop: LandingStop = {
    rc: 3,
    action: "hold landing; ledger moved",
    recorded: "x",
    lastReason: "x",
  };
  const run = execute(A, {}, { recheck: () => stop });
  assert.equal(run.got, stop);
  assert.ok(!run.events.some((event) => event[0] === "write" || event[1] === "merge"));
});

void test("O6-O8: the attempt marker settles, holds, or clears for a fresh retry", () => {
  const admitted = execute(A, {}, { marker: () => dict({ state: "admitted" }) });
  assert.ok(admitted.got instanceof LandingSettled);
  assert.equal(admitted.got.status, "merged");
  assert.deepEqual(admitted.events.at(-1), SAVED);
  const pending = execute(A, {}, { marker: () => dict({ state: "pending" }) });
  const unknown =
    "queue outcome unknown: a previous attempt for this head did not finish; verify queue status before retrying";
  assert.deepEqual(pending.got, held("receipt-or-forge", unknown, "orch.py land-check --retry"));
  const retried = { ...A, retry_removed: "ev-1" };
  const fresh = execute(
    retried,
    {},
    {
      marker: () => dict({ state: "pending", retry_removed: "ev-0" }),
      forge: (operation: string) =>
        operation === "status"
          ? dict({ status: "removed", reason: "flaky", removal_id: "ev-1" })
          : dict(RANGE),
    },
  );
  assert.deepEqual(fresh.got, PASSED);
  assert.ok(fresh.events.some((event) => event[0] === "unlink"));
  assert.equal(fresh.a["_confirmed_retry_removed"], "ev-1");
});

void test("O9: GitHub's before_mutate recheck hold ends the call before the pending marker", () => {
  const stop: LandingStop = {
    rc: 3,
    action: "hold landing; moved",
    recorded: "x",
    lastReason: "x",
  };
  let rechecks = 0;
  const run = execute(
    GITHUB,
    {},
    {
      recheck: () => (++rechecks === 2 ? stop : null),
      forge: (operation: string, _a: LandArgs, options: ForgeCallOptions) => {
        if (operation === "merge") options.beforeMutate?.();
        return dict(RANGE);
      },
    },
  );
  assert.equal(run.got, stop);
  assert.ok(!run.events.some((event) => event[0] === "write"));
});

void test("O10, O16: a failed mutation clears the marker and holds", () => {
  const failed = execute(
    A,
    {},
    {
      forge: (operation: string) => {
        if (operation === "merge") throw new PyValueError("adapter merge failed");
        return operation === "status" ? dict({ status: "not admitted" }) : dict(RANGE);
      },
    },
  );
  assert.deepEqual(failed.got, held("receipt-or-forge", "adapter merge failed"));
  assert.deepEqual(failed.events.at(-1), ["unlink", marker(A, "merge")]);
  assert.equal(failed.a["_landing_recovery"], null);
  const unknown = execute(
    A,
    {},
    {
      forge: (operation: string) => {
        if (operation === "merge") throw new UnknownRequiredChecks("unknown checks", "orch.py fix");
        return operation === "status" ? dict({ status: "not admitted" }) : dict(RANGE);
      },
    },
  );
  assert.deepEqual(unknown.got, held("receipt-or-forge", "unknown checks", "orch.py fix"));
});

void test("O11: an unknown queue outcome checks the status and names what it said", () => {
  let statuses = 0;
  const run = execute(
    A,
    { useQueue: true },
    {
      forge: (operation: string) => {
        if (operation === "queue") throw new QueueOutcomeUnknown("enqueue timed out");
        if (operation === "status")
          return dict({ status: ++statuses === 1 ? "not admitted" : "unknown" });
        return dict(RANGE);
      },
    },
  );
  const detail = `enqueue timed out; queue outcome unknown; status check: ${CHECK}`;
  const recovery = receiptPreflight(A, ADMISSION.ledgerRealpath, [], A);
  assert.deepEqual(run.got, held("receipt-or-forge", detail, recovery));
  // The pending marker stays: the queue may hold the PR.
  assert.ok(!run.events.some((event) => event[0] === "unlink"));
  const settled = execute(
    A,
    { useQueue: true },
    {
      forge: (operation: string) => {
        if (operation === "queue") throw new QueueOutcomeUnknown("queue outcome unknown: lost");
        if (operation === "status")
          return dict(
            ++statuses === 3
              ? { status: "not admitted" }
              : { status: "pending", head: H, base_ref: "main" },
          );
        return dict(RANGE);
      },
    },
  );
  assert.ok(settled.got instanceof LandingSettled);
  assert.equal(settled.got.status, "queued");
});

void test("O15: an unusable landing lock holds as receipt-unwritable without the input digest", () => {
  const run = execute(
    A,
    {},
    {
      blocking: () => {
        throw new LandingLockUnusable("restore the landing lock");
      },
    },
  );
  assert.deepEqual(run.got, {
    rc: 3,
    action: "hold landing; restore the landing lock",
    recorded: "receipt-unwritable",
    lastReason: "receipt-unwritable",
    withoutInputs: true,
  });
});

void test("O18: what Python reads before its first effect defers first, with nothing changed", () => {
  const unlinked = Object.fromEntries(
    Object.entries(GITHUB).filter(([key]) => key !== "_linked_issues"),
  );
  const cases: [LandArgs, Parameters<typeof execute>[1]][] = [
    [A, { current: dict({ ...RANGE, head: 7 }) }],
    [A, { current: dict({ ...RANGE, base: null }) }],
    [unlinked, {}],
    [GITHUB, { useQueue: true, inputs: { merge_queue_checks: ["in-queue"] } }],
    [A, { attestation: { signal: 7 } }],
    // The retry a hold may name.
    [{ ...A, _landing_retry_command: 7 }, {}],
  ];
  for (const [a, input] of cases) {
    const run = execute(a, input);
    assert.ok(run.got instanceof Defer, String(run.got));
    assert.deepEqual(run.events, []);
    assert.deepEqual(run.lines, []);
    assert.deepEqual(run.a, a);
  }
  // A Defer after the namespace changed leaves it as it started.
  const late = execute(
    A,
    {},
    {
      forge: (operation: string, a: Record<string, unknown>) => {
        a["_landing_recovery"] = "x";
        if (operation === "status") throw new Defer("a late defer");
        return dict(RANGE);
      },
    },
  );
  assert.ok(late.got instanceof Defer);
  assert.deepEqual(late.a, A);
  assert.deepEqual(late.lines, []);
});

void test("O20: what only GitHub or the queue reads does not defer an executable merge", () => {
  const unlinked = Object.fromEntries(
    Object.entries(A).filter(([key]) => key !== "_linked_issues"),
  );
  const cases: [LandArgs, Parameters<typeof execute>[1]][] = [
    [unlinked, {}],
    [A, { inputs: { merge_queue_checks: ["in-queue"] } }],
  ];
  for (const [a, input] of cases) assert.deepEqual(execute(a, input).got, PASSED);
});

void test("O22: the worktree advice prints only when it says something; a late Defer prints nothing", () => {
  const quiet = execute(A, {}, { advice: () => "" });
  assert.deepEqual([quiet.got, quiet.lines], [PASSED, ["merged"]]);
  // The admission file's advisory waits for the end of the call, so a Defer discards it.
  const late = execute(
    A,
    {},
    {
      write: (path: string) => {
        if (path === SAVED[1]) throw new PyOSError("EACCES");
      },
      advice: () => {
        throw new Defer("a late defer");
      },
    },
  );
  assert.ok(late.got instanceof Defer);
  assert.ok(late.events.some((event) => event[0] === "write" && event[1] === SAVED[1]));
  assert.deepEqual([late.lines, late.a], [[], A]);
});

void test("O24: a fresh retry's queue decides its required checks before the marker clears", () => {
  const retried = { ...A, retry_removed: "ev-1" };
  const attempt = (saved: PyObject, check: Record<string, PyJson>, useQueue = true) =>
    execute(
      retried,
      { useQueue },
      {
        marker: () => saved,
        forge: (operation: string) =>
          operation === "status"
            ? dict({ status: "removed", reason: "flaky", removal_id: "ev-1" })
            : dict({ ...RANGE, checks: [dict({ required: true, ...check })] }),
      },
    );
  const fresh = dict({ state: "pending", retry_removed: "ev-0" });
  // Python's Unicode version decides U+1FAE8 and U+0558 (#1737 R1): the marker stays.
  for (const check of [
    { name: "\u{1fae8} flaky e2e", status: "pending" },
    { name: "\u0558", status: "success" },
  ]) {
    const run = attempt(fresh, check);
    assert.ok(run.got instanceof Defer, check.name);
    assert.ok(!run.events.some((event) => event[0] === "unlink"), check.name);
    assert.deepEqual([run.lines, run.a], [[], retried]);
  }
  // Python clears the marker before the pending checks hold, a Latin or Cyrillic name's too.
  for (const name of ["ci", "Compilación", "Сборка"]) {
    const holding = attempt(fresh, { name, status: "pending" });
    assert.equal((holding.got as LandingStop).recorded, "checks-pending", name);
    assert.ok(
      holding.events.some((event) => event[0] === "unlink"),
      name,
    );
  }
  // A status that is not ASCII is no status, so it does not hold, and the marker clears (B6l).
  const unknown = attempt(fresh, { name: "ci", status: "PÉNDING" });
  assert.deepEqual(unknown.got, PASSED);
  assert.ok(unknown.events.some((event) => event[0] === "unlink"));
  // A merge reads no required check, so the same name lets it clear the marker and merge.
  const merged = attempt(fresh, { name: "Compilación", status: "pending" }, false);
  assert.deepEqual(merged.got, PASSED);
  assert.ok(merged.events.some((event) => event[0] === "unlink"));
  // A marker of this retry settles before any check is read.
  const admitted = attempt(dict({ state: "admitted", retry_removed: "ev-1" }), {
    name: "Compilación",
    status: "pending",
  });
  assert.ok(admitted.got instanceof LandingSettled);
  assert.equal(admitted.got.status, "queued");
});

void test("O25: past the first probe's effect a name Python's Unicode decides holds only where Python's answers part, and no Defer follows an effect (#1737 R2)", () => {
  const R = "\u{1fae8} flaky e2e";
  const B = "\u200b flaky e2e";
  const check = (name: string, status = "pending") => dict({ name, required: true, status });
  const S = check("Сборка");
  // A waiting queue: the first probe holds on Сборка (clearing an older marker when `fresh`) and
  // sleeps; the second answers `second`, the later ones `later`.
  const probes = (
    second: PyObject[] | Error,
    later: PyObject[] = [],
    fresh = true,
    useQueue = true,
  ) => {
    let [reads, markers] = [0, 0];
    return execute(
      { ...A, wait_checks: true, retry_removed: fresh ? "ev-1" : null },
      { useQueue },
      {
        marker: () =>
          fresh && ++markers === 1 ? dict({ state: "pending", retry_removed: "ev-0" }) : null,
        forge: (operation: string) => {
          if (operation === "status")
            return dict(
              fresh
                ? { status: "removed", reason: "flaky", removal_id: "ev-1" }
                : { status: "not admitted" },
            );
          if (operation !== "read") return dict(RANGE);
          reads += 1;
          const checks = reads === 1 ? [S] : reads === 2 ? second : later;
          if (checks instanceof Error) throw checks;
          return dict({ ...RANGE, checks });
        },
      },
    );
  };
  const kinds = (run: Run) => run.events.map((event) => String(event[0]));
  const mutated = (run: Run) =>
    run.events.some(
      (event) => event[0] === "forge" && (event[1] === "queue" || event[1] === "merge"),
    );
  const holds = (run: Run, names: string) => {
    const stop = run.got as LandingStop;
    assert.equal(stop.recorded, "checks-pending");
    assert.equal(
      stop.action,
      `hold landing; wait for required checks on ${H}, then rerun this command (pending: ${names})`,
    );
    assert.ok(!mutated(run) && !kinds(run).includes("write"));
  };
  // Rows 1, 2 and 4: A (R printable) and B (R skipped) part, so A holds with the marker gone as
  // Python left it, and B, whose name no Python reads printable, goes on as Python does.
  for (const [second, names] of [
    [[check(R)], R],
    [[check(R, "failure")], R],
    [[S, check(R, "failure")], `Сборка, ${R}`],
  ] as const) {
    const run = probes([...second]);
    holds(run, names);
    assert.equal(kinds(run).filter((kind) => kind === "unlink").length, 1);
    assert.deepEqual(
      probes(second.map((c) => (c.get("name") === R ? check(B, c.get("status") as string) : c)))
        .got,
      PASSED,
    );
  }
  // Both fail, but A names R in the failed list and B does not, so the port holds.
  holds(probes([check("Сборка", "failure"), check(R, "failure")]), `Сборка, ${R}`);
  // Сборка failed and R pending: both readings fail on Сборка alone, so the port fails as Python.
  const failed = probes([check("Сборка", "failure"), check(R)]).got as LandingStop;
  assert.equal(failed.action, `hold landing; required checks failed on ${H} (failed: Сборка)`);
  // Rows 3 and 5: both answers wait on Сборка or pass R, so the port goes on and queues.
  for (const second of [[S, check(R)], [check(R, "success")]]) {
    const run = probes(second);
    assert.deepEqual(run.got, PASSED);
    assert.ok(mutated(run));
  }
  // A merge reads no required check, at any probe.
  assert.deepEqual(probes([check(R)], [], true, false).got, PASSED);
  // G2: any Defer of a later probe holds on the last pending names, with or without the marker.
  for (const fresh of [true, false])
    holds(probes(new Defer("a later probe Python decides"), [], fresh), "Сборка");
  // Before any effect a Defer stays one: nothing printed, the namespace as it was.
  const first = execute(
    { ...A, wait_checks: true },
    { useQueue: true },
    {
      forge: (operation: string) => {
        if (operation === "read") throw new Defer("a first probe Python decides");
        return dict(RANGE);
      },
    },
  );
  assert.ok(first.got instanceof Defer);
  assert.deepEqual([first.lines, first.a], [[], { ...A, wait_checks: true }]);
  // The queue call's own Defer, past the pending marker, holds as Python's next run reads that
  // marker; mutation-defers.test.ts has the rows (G3).
  const queued = execute(
    A,
    { useQueue: true },
    {
      forge: (operation: string) => {
        if (operation === "queue") throw new Defer("the queue's outcome Python decides");
        return dict(operation === "status" ? { status: "not admitted" } : RANGE);
      },
    },
  );
  assert.equal((queued.got as LandingStop).recorded, "receipt-or-forge");
});
