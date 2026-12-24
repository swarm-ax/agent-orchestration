// F14 rows for `_finish_landing` and `execute_queue_or_merge` on fakes and base-world-harness's
// scripted git; finish.process.test.ts compares the rest with Python.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { landCheckCommand } from "../command.ts";
import type { LandArgs } from "../command.ts";
import type { JsonObject } from "../ports.ts";
import type { Answer } from "./base-world-harness.process.test.ts";
import {
  effectGuard,
  freshReceipt,
  IDENTITY_CHANGED,
  LandingLockUnusable,
  PendingRequiredChecks,
  policyBlobDigest,
  PyOSError,
  PyValueError,
  sortedDumps,
  statusCommand,
  targetLockPath,
} from "./entry.ts";
import type { PyJson, PyObject } from "./entry.ts";
import {
  A1,
  B,
  COORDINATES,
  EVIDENCE,
  H,
  INPUTS,
  LEDGER,
  N,
  R,
  RANGE,
  REF,
  SAVED,
  WRITE,
  decision,
  dict,
  finish,
  held,
  passed,
  setup,
} from "./finish-fakes.test.ts";
import type { Event } from "./finish-fakes.test.ts";

void test("F14.2 and F14.4: the decision becomes the --write-receipt receipt after the effect guard", () => {
  const { got, events, lines } = finish(WRITE, null);
  const next = "pass the receipt to land-check --receipt FILE --operation queue or merge";
  assert.deepEqual(got, passed(next + "; then announce"));
  assert.deepEqual(events, [
    ["effect", null],
    ["write", "w.json", sortedDumps(decision()) + "\n"],
  ]);
  assert.deepEqual(lines, []);
  const text = sortedDumps(decision());
  assert.ok(text.startsWith('{"base": "' + R + '", "base_ref": "main", "base_tip": '), text);
  // The GitHub adapter and a queue merge; a waiver and the queue join the decision.
  const queue = { ...INPUTS, enqueue: true };
  const waived = { ...EVIDENCE, waived_verification: { reason: "docs" } };
  const github = finish({ ...WRITE, adapter: "github" }, null, { inputs: queue, evidence: waived });
  assert.equal(
    (github.got as { action: string }).action,
    "pass the receipt to land-check --receipt FILE --operation merge; then announce",
  );
  const expected = decision(
    { waived_verification: new Map([["reason", "docs"]]), queue: true },
    queue,
    waived,
  );
  assert.deepEqual(github.events.at(-1), ["write", "w.json", sortedDumps(expected) + "\n"]);
});

void test("F14.4: a --forge-state queue prints the manual queue route only once the receipt is written", () => {
  const a = { ...WRITE, adapter: null, forge_state: "state.json" };
  const queue = { ...INPUTS, enqueue: true };
  const { got, events, lines } = finish(a, null, { inputs: queue, action: "land now" });
  const next =
    "pass the receipt to the repository's landing process for queue admission and status";
  assert.deepEqual(got, passed(next));
  assert.equal(events.at(-1)?.[0], "write");
  assert.deepEqual(lines.slice(0, 2), [
    `enqueue: use the repository Land process for ${REF} at ${H}`,
    "Land: make land",
  ]);
  const failed = finish(
    a,
    null,
    { inputs: queue },
    {
      write: () => {
        throw new PyOSError("EACCES");
      },
    },
  );
  assert.deepEqual(
    failed.got,
    held("receipt-unwritable", "make the landing receipt path writable"),
  );
  assert.deepEqual(failed.lines, []);
  // A policy Land that is not text defers before the effect guard and the write.
  const odd = finish(a, null, { inputs: { ...queue, land: 7 } });
  assert.ok(odd.got instanceof Defer);
  assert.deepEqual([odd.events, odd.lines], [[], []]);
});

void test("F14.3, F14.12 and F14.13: the holds, each without the gate's input digest", () => {
  const confirm = finish({ ...WRITE, queue_confirmation: "pending" }, null);
  const run = landCheckCommand({ ...WRITE, queue_confirmation: "pending" });
  assert.deepEqual(
    confirm.got,
    held("receipt-or-forge", `queue confirmation requires a merge queue; run ${run}`),
  );
  assert.deepEqual(confirm.events, []);
  const guard = finish(
    WRITE,
    null,
    {},
    {
      effect: () => {
        throw new PyValueError("identity changed");
      },
    },
  );
  assert.deepEqual(guard.got, held("receipt-or-forge", "identity changed"));
  const unusable = new LandingLockUnusable("landing lock x is unusable (busy); fix it");
  const locked = finish(
    SAVED,
    decision(),
    {},
    {
      lock: () => {
        throw unusable;
      },
    },
  );
  assert.deepEqual(locked.got, held("receipt-unwritable", unusable.message));
  const pending = new PendingRequiredChecks(H, ["ci"]);
  const checks = finish(
    SAVED,
    decision(),
    {},
    {
      forge: (operation: string) => {
        if (operation === "merge") throw pending;
        return dict(RANGE);
      },
    },
  );
  assert.deepEqual(
    checks.got,
    held("checks-pending", `${pending.message}; retry with orch.py land-check --retry`),
  );
  // Python lets every other error through.
  const crash = finish(
    WRITE,
    null,
    {},
    {
      effect: () => {
        throw new TypeError("boom");
      },
    },
  );
  assert.ok(crash.got instanceof TypeError);
});

void test("F14.5 and F14.6: a receipt must be the decision, and a queued one needs an executable merge queue", () => {
  const fresh = freshReceipt({ ...SAVED });
  const other = finish(SAVED, decision({ risk: "low" }));
  assert.deepEqual(
    other.got,
    held("receipt-or-forge", `receipt does not match current policy or evidence; rerun ${fresh}`),
  );
  assert.deepEqual(other.events, []);
  const queue = { inputs: { ...INPUTS, enqueue: true } };
  const queued = decision({ decision: "queued", queue: true }, queue.inputs);
  for (const a of [SAVED, { ...SAVED, adapter: "github" }, { ...SAVED, operation: "queue" }]) {
    const inputs = a === SAVED ? {} : queue;
    const { got } = finish(a, queued, inputs);
    const status = statusCommand({ ...a });
    assert.deepEqual(
      got,
      held("receipt-or-forge", `already queued; run ${status}`),
      String(a["adapter"]),
    );
  }
  // An executable merge queue confirms the queued receipt under the lock.
  const status = statusCommand({ ...SAVED });
  const confirmed = finish(SAVED, queued, queue);
  const lock = targetLockPath(setup().ports.queue.files, LEDGER, REF);
  assert.deepEqual(
    confirmed.got,
    passed(`receipt confirms queued; check current status with ${status}; then announce`),
  );
  assert.deepEqual(confirmed.events, [
    ["lock", lock],
    ["forge", "read", null, { attestation: null }],
    ["recheck", LEDGER],
    ["effect", H],
  ]);
});

void test("F14.7 and F14.11: an executable merge reads, checks and merges the live range under the lock", () => {
  const attestation = { signal: "trusted-adapter" };
  const { got, events } = finish(SAVED, decision(), { attestation });
  assert.deepEqual(got, passed(`merged; then announce; advice for ${H}`));
  const lock = targetLockPath(setup().ports.queue.files, LEDGER, REF);
  const options = { attestation: new Map([["signal", "trusted-adapter"]]) };
  assert.deepEqual(events, [
    ["lock", lock],
    ["forge", "read", null, options],
    ["recheck", LEDGER],
    ["effect", H],
    ["forge", "merge", H, options],
  ]);
  // A status attestation reads the range without it; an --operation queue gives "queued".
  const status = { signal: "status:review/cross-family/abc" };
  const queued = finish({ ...SAVED, operation: "queue" }, decision(), { attestation: status });
  assert.deepEqual(queued.got, passed("queued; then announce"));
  assert.deepEqual(queued.events[1], ["forge", "read", null, { attestation: null }]);
  assert.ok(finish(SAVED, decision(), { attestation: { signal: 7 } }).got instanceof Defer);
});

void test("F14.7: a live range that moved holds with the fresh receipt, and GitHub reads the closing issues", () => {
  const fresh = freshReceipt({ ...SAVED });
  const moved = finish(SAVED, decision(), {}, { forge: () => dict({ ...RANGE, draft: true }) });
  const text = `forge range changed before execution; rerun ${fresh}`;
  assert.deepEqual(moved.got, held("receipt-or-forge", `${text}; retry with ${fresh}`));
  assert.ok(!moved.events.some((event) => event[0] === "effect"));
  const github = { ...SAVED, adapter: "github" };
  const closing = finish(github, decision(), {}, { closing: () => ["github.com/o/r#9"] });
  assert.equal((closing.got as { rc: number }).rc, 3);
  assert.deepEqual(closing.events[2], ["closing", REF, H, "main"]);
  assert.equal((finish(github, decision()).got as { rc: number }).rc, 0);
});

void test("B7: an F14 merge never reaches its effect from a live range that drifted after admission", () => {
  // The assets land-check decided from, unchanged before the effect (effect-guard.test.ts).
  const SAME = { decided: "", read: () => "" };
  const merge = (a: LandArgs, read: PyObject | Error) =>
    finish(
      a,
      decision(),
      {},
      {
        effect: (live: PyObject | null) => effectGuard(a, SAME)(live),
        forge: (operation: string) => {
          if (operation !== "read") return dict(RANGE);
          if (read instanceof Error) throw read;
          return read;
        },
      },
    );
  const live = (fields: Record<string, PyJson> = {}) => dict({ ...RANGE, ...fields });
  const effects = (events: readonly Event[]) =>
    events.filter((event) => event[0] === "forge" && event[1] !== "read");
  const rows: [string, LandArgs, PyObject | Error][] = [
    ["moved head", SAVED, live({ head: N })],
    ["closed", SAVED, new PyValueError("the pull request is closed")],
    ["draft", SAVED, live({ draft: true })],
    ["linked issue changed", SAVED, live({ linked_issues: ["github.com/o/r#1"] })],
    ["failed read", SAVED, new PyValueError("forge adapter read failed")],
    ["unreadable", SAVED, new PyOSError("forge adapter unreachable")],
    ["--head drift", { ...SAVED, head: H.toUpperCase() }, live()],
  ];
  for (const [name, a, read] of rows) {
    const { got, events } = merge(a, read);
    assert.notDeepEqual(got, passed(`merged; then announce; advice for ${H}`), name);
    assert.deepEqual(effects(events), [], name);
    if (name === "--head drift") assert.ok(JSON.stringify(got).includes(IDENTITY_CHANGED));
  }
  // The same range merges once, a reordered set of the same linked issues too.
  for (const read of [live(), live({ linked_issues: ["github.com/o/r#1", "github.com/o/r#2"] })]) {
    const { got, events } = merge(SAVED, read);
    assert.deepEqual(got, passed(`merged; then announce; advice for ${H}`));
    assert.deepEqual(
      effects(events).map((event) => event.slice(0, 3)),
      [["forge", "merge", H]],
    );
    // The guard runs after the live read, and the merge follows it with nothing between.
    const at = (operation: string) =>
      events.findIndex((event) => event[0] === "forge" && event[1] === operation);
    const guard = events.findIndex((event) => event[0] === "effect");
    assert.ok(at("read") !== -1 && at("read") < guard, JSON.stringify(events));
    assert.equal(at("merge"), guard + 1, JSON.stringify(events));
  }
});

void test("F14.8 and F14.10: the queue prints its status command first, and a recheck hold stops it", () => {
  const status = statusCommand({ ...SAVED });
  const queue = { inputs: { ...INPUTS, enqueue: true, merge_queue_checks: "in-queue" } };
  const receipt = decision({ queue: true }, queue.inputs);
  const github = finish({ ...SAVED, adapter: "github" }, receipt, queue);
  assert.deepEqual(github.got, passed("queued; run the status command above; then announce"));
  const shown = statusCommand({ ...SAVED, adapter: "github" });
  assert.deepEqual(github.lines, [`status: ${shown}`, "queued by github"]);
  assert.deepEqual(github.events.slice(-3), [
    ["github", H, true, "land"],
    ["options", null, "make land", "in-queue", "repo"],
    ["recheck", LEDGER],
  ]);
  const executable = finish(SAVED, receipt, queue);
  assert.deepEqual(executable.got, passed("queued; run the status command above; then announce"));
  assert.deepEqual(executable.lines, [`status: ${status}`, "queued by the adapter"]);
  const stop = {
    rc: 3,
    action: "hold landing; ledger moved",
    recorded: "review",
    lastReason: "review",
  };
  let rechecks = 0;
  const before = finish(SAVED, receipt, queue, {
    recheck: () => (++rechecks === 2 ? stop : null),
  });
  assert.deepEqual(before.got, stop);
  assert.deepEqual(before.lines, [`status: ${status}`, "queued by the adapter"]);
  const first = finish(SAVED, decision(), {}, { recheck: () => stop });
  assert.deepEqual(first.got, stop);
  assert.ok(!first.events.some((event) => event[0] === "effect"));
});

/** A base moved from B to N: both tips hold the same policy, B is N's ancestor, the head is not,
 * and the head still forks at the reviewed base R. */
const POLICY = policyBlobDigest("", A1);
const agents = (commit: string): Record<string, Answer> => ({
  [`ls-tree -z ${commit} -- .agents AGENTS.md`]: { rc: 0, out: `100644 blob ${A1}\tAGENTS.md\0` },
});
const MOVED: Record<string, Answer> = {
  ...agents(B),
  ...agents(N),
  [`merge-base --is-ancestor ${B} ${N}`]: { rc: 0 },
  [`merge-base --is-ancestor ${H} ${N}`]: { rc: 1 },
  [`merge-base --all ${N} ${H}`]: { rc: 0, out: `${R}\n` },
};
const QUEUE: JsonObject = { ...INPUTS, enqueue: true };

void test("F14.5 and F14.10: an executable queue gets the raw receipt a base move realigned", () => {
  // The receipt names B; the range has moved to N with the same policy since it was written.
  const range = dict({ ...RANGE, base: N });
  const saved = decision({ policy_blob_oid: POLICY, queue: true }, QUEUE);
  const run = finish(
    SAVED,
    saved,
    { inputs: QUEUE },
    { forge: () => dict({ ...RANGE, base: N }) },
    {
      spec: { local: [B, N, H], reads: MOVED, fetches: {} },
      preflight: {
        current: range,
        coordinates: COORDINATES.map(([key, value]) => [key, key === "base_tip" ? N : value]),
      },
    },
  );
  assert.deepEqual(run.got, passed("queued; run the status command above; then announce"));
  assert.deepEqual(
    run.events.find((event) => event[0] === "executable"),
    ["executable", H, saved, "land"],
  );
});

void test("F14.9: under --adapter github, a moved base fetches the pull's head on any host", () => {
  const target = "ghe.example.com/o/r#12";
  const fields = { ...RANGE, repo: "ghe.example.com/o/r", target };
  const named = (key: string, value: PyJson): PyJson =>
    key === "repo" ? fields.repo : key === "target" || key === "ref" ? target : value;
  const coordinates = COORDINATES.map(([key, value]): [string, PyJson] => [key, named(key, value)]);
  const saved = decision(
    { ...Object.fromEntries(coordinates), policy_blob_oid: POLICY, queue: true },
    QUEUE,
  );
  // The head is missing; only the pull's ref brings it, and only the adapter says it is GitHub's.
  const reads: Record<string, Answer> = {
    ...MOVED,
    remote: { rc: 0, out: "origin\n" },
    "remote get-url -- origin": { rc: 0, out: "git@ghe.example.com:o/r.git\n" },
  };
  const run = finish(
    { ...SAVED, adapter: "github", ref: target, target },
    saved,
    { inputs: QUEUE },
    { forge: () => dict({ ...fields, base: N }) },
    {
      spec: {
        local: [B, N],
        reads,
        fetches: { "origin refs/pull/12/head": { rc: 0, brings: [H] } },
      },
      preflight: { item: { repo: fields.repo, itemId: "12" }, current: dict(fields), coordinates },
    },
  );
  assert.deepEqual(run.got, passed("queued; run the status command above; then announce"));
  assert.ok(run.calls.some((call) => call.includes("refs/pull/12/head")));
});

void test("a --write-receipt or a retry command that is not text defers first", () => {
  const odd = finish({ ...WRITE, write_receipt: 7 }, null);
  assert.ok(odd.got instanceof Defer);
  assert.deepEqual([odd.events, odd.lines], [[], []]);
  // A hold after the queue mutation names the retry command, so one Python quotes defers first.
  const retry = finish({ ...SAVED, _landing_retry_command: 7 }, decision({ queue: true }), {
    inputs: { ...INPUTS, enqueue: true },
  });
  assert.ok(retry.got instanceof Defer);
  assert.deepEqual([retry.events, retry.lines], [[], []]);
});
