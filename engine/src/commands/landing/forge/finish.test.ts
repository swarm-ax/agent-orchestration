// F14 rows for `_finish_landing` and `execute_queue_or_merge` on fakes and base-world-harness's
// scripted git; finish.process.test.ts compares the rest with Python.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { fingerprint } from "../args.ts";
import { landCheckCommand } from "../command.ts";
import type { LandArgs } from "../command.ts";
import type { JsonObject } from "../ports.ts";
import { world } from "./base-world-harness.process.test.ts";
import type { Answer, WorldSpec } from "./base-world-harness.process.test.ts";
import {
  finishLanding,
  freshReceipt,
  LandingLockUnusable,
  PendingRequiredChecks,
  policyBlobDigest,
  PyOSError,
  PyValueError,
  sortedDumps,
  statusCommand,
  targetLockPath,
} from "./entry.ts";
import type {
  FinishInput,
  FinishPorts,
  LandingPreflight,
  OneCallPorts,
  PyJson,
  PyObject,
  StateFiles,
} from "./entry.ts";

const [B, H, R, N, A1] = ["1a", "2b", "3c", "4d", "5e"].map((pair) => pair.repeat(20)) as [
  string,
  string,
  string,
  string,
  string,
];
const REF = "github.com/o/r#12";
const LEDGER = "led/ledger.jsonl";
const RANGE: Record<string, PyJson> = {
  repo: "github.com/o/r",
  target: REF,
  base: B,
  base_ref: "main",
  head: H,
  merge_queue: true,
  linked_issues: ["github.com/o/r#2", "github.com/o/r#1"],
  draft: false,
};
const COORDINATES: [string, PyJson][] = [
  ["repo", "github.com/o/r"],
  ["target", REF],
  ["base_tip", B],
  ["base_ref", "main"],
  ["head", H],
  ["ref", REF],
  ["risk", "high"],
];
const WRITE: LandArgs = {
  ref: REF,
  risk: "high",
  adapter: "/opt/adapter",
  target: REF,
  receipt: null,
  write_receipt: "w.json",
  operation: null,
  forge_state: null,
  ledger: LEDGER,
  base: R,
  head: H,
  _landing_retry_command: "orch.py land-check --retry",
};
const SAVED: LandArgs = { ...WRITE, receipt: "r.json", write_receipt: null, operation: "merge" };
const INPUTS: JsonObject = { land: "make land", merged_result_check: null };
const EVIDENCE: JsonObject = { selected: { reviews: [] }, rounds: [] };
const ACTION = "land now; then announce";
const dict = (fields: Record<string, PyJson>): PyObject => new Map(Object.entries(fields));

type Event = readonly unknown[];

/** The finish's fakes: every call lands in `events`; `script` answers the forge, the closing
 * references, the recheck and the two queue functions. */
function setup(
  script: Partial<Record<string, (...args: never[]) => unknown>> = {},
  spec: WorldSpec = { local: [B, H], reads: {}, fetches: {} },
) {
  const events: Event[] = [];
  const lines: string[] = [];
  const files: StateFiles = {
    readJson: () => assert.fail("no read"),
    atomicText: (path, text) => {
      events.push(["write", path, text]);
      (script["write"] as (() => void) | undefined)?.();
    },
    unlink: () => assert.fail("no unlink"),
    exists: () => false,
    realpath: (path) => `/real/${path}`,
    abspath: (path) => `/abs/${path}`,
    makedirs: () => undefined,
  };
  const git = world(spec);
  const call = (name: string, fallback: unknown) =>
    (script[name] as ((...args: unknown[]) => unknown) | undefined) ?? (() => fallback);
  const ports: FinishPorts = {
    queue: {
      files,
      locks: {
        lock: (path, work) => {
          events.push(["lock", path]);
          (script["lock"] as (() => void) | undefined)?.();
          return work();
        },
        tryLock: () => assert.fail("blocking lock only"),
      },
      context: { env: { HOME: "/home/u" }, cwd: "/work" },
      out: (line) => lines.push(line),
      forge: (operation, current, options = {}) => {
        events.push(["forge", operation, current === null ? null : current.get("head"), options]);
        return call("forge", dict(RANGE))(operation) as PyJson;
      },
      repoDir: (directory) => (directory === "." ? "repo" : directory),
      isBaseInvariant: () => assert.fail("the queue functions are faked"),
      verifyLiveRange: () => assert.fail("the queue functions are faked"),
      validateEffect: (live) => {
        events.push(["effect", live === null ? null : live.get("head")]);
        call("effect", undefined)();
      },
    },
    git: { exec: git.exec, env: { PATH: "/usr/bin" }, clock: git.clock, gitDeadline: null },
    closingIssues: (target, head, baseRef) => {
      events.push(["closing", target, head, baseRef]);
      return call("closing", ["github.com/o/r#2", "github.com/o/r#1"])() as string[];
    },
    oneCall: new Proxy({} as OneCallPorts, { get: () => assert.fail("see finish-once.test.ts") }),
    recheck: (_a, ledger) => {
      events.push(["recheck", ledger]);
      return call("recheck", null)() as ReturnType<FinishPorts["recheck"]>;
    },
    advicePlan: () => ({ repoDir: "repo" }),
    landingAdvice: (_a, head) => `; advice for ${head}`,
    queueGithub: (queue, _a, current, live, receipt, attestation, land, options) => {
      events.push(["github", current.get("head"), live === current, receipt.get("decision")]);
      events.push(["options", attestation, land, options.regime, options.repoDir]);
      queue.out("queued by github");
      options.beforeMutate?.();
      return call("github", "queued")() as string;
    },
    queueExecutable: (queue, _a, current, saved, receipt, _attestation, options) => {
      events.push(["executable", current.get("head"), saved, receipt.get("decision")]);
      queue.out("queued by the adapter");
      options.beforeMutate?.();
      return call("executable", "queued; run the status command above")() as string;
    },
  };
  return { ports, events, lines, calls: git.calls };
}

function finish(
  a: LandArgs,
  saved: PyObject | null,
  input: Partial<FinishInput> = {},
  script: Parameters<typeof setup>[0] = {},
  moved: { readonly spec?: WorldSpec; readonly preflight?: Partial<LandingPreflight> } = {},
) {
  const run = setup(script, moved.spec);
  const preflight: LandingPreflight = {
    item: { repo: "github.com/o/r", itemId: "12" },
    current: dict(RANGE),
    coordinates: COORDINATES,
    ...moved.preflight,
    saved,
  };
  const full: FinishInput = {
    repo: "github.com/o/r",
    inputs: INPUTS,
    evidence: EVIDENCE,
    action: ACTION,
    attestation: null,
    admission: { ledgerRealpath: "/real/led/ledger.jsonl", raw: a },
    ...input,
  };
  try {
    return { got: finishLanding(run.ports, { ...a }, preflight, full), ...run };
  } catch (error) {
    return { got: error, ...run };
  }
}

/** The F14.2 decision for the fakes' range, policy and evidence. */
function decision(extra: Record<string, PyJson> = {}, inputs = INPUTS, evidence = EVIDENCE) {
  return new Map<string, PyJson>([
    ["version", 1],
    ["decision", "land"],
    ...COORDINATES,
    ["base", R],
    ["ledger_repo", "github.com/o/r"],
    ["linked_issues", ["github.com/o/r#1", "github.com/o/r#2"]],
    ["policy", fingerprint(inputs)],
    ["evidence", fingerprint(evidence)],
    ...Object.entries(extra),
  ]);
}

const passed = (action: string) => ({
  rc: 0,
  action,
  recorded: null,
  lastReason: null,
  passed: true,
});
const held = (reason: string, action: string) => ({
  rc: 3,
  action: "hold landing; " + action,
  recorded: reason,
  lastReason: reason,
  withoutInputs: true,
});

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
