// A partial observation, or one whose worker is no ID, on a receipt that already has its `select`
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
// row, against orch.py (B11b).
//
// Answered: the replay's verdict (`ok` or `unverified`), the `mismatch` hold of `--resumed`, and
// each refusal Python gives on this route (worker and orchestrator receipts): another worker, another turn, an explicit turn against
// the observed one, the receipt's context, the review cap and a paused plan.
// Deferred unchanged: a partial observation whose worker is no ID (its advisory repeats the worker),
// an observed turn that is no ID, a non-resumed effort edit, a binding of another ref, a retro
// reservation, a bound shorthand receipt, a gate index that turns invalid at the gate lock.
// Never: a pass where Python refuses, or any write by a deferred call.
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  assets,
  lines,
  makeLock,
  NOW,
  paused,
  receipt,
  ref,
  rounds,
  runCases,
  sandbox,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

const args = [
  "--ref",
  ref,
  "--selection",
  "sel-1",
  "--now",
  NOW,
  "--harness",
  "t3",
  "--observed",
  "seen.json",
];
const run = "turn%253A01";
const gates = { "ledger.jsonl.gates.json": "{}" };
const seen = (extra: Fields) =>
  JSON.stringify({
    providerInstanceId: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    serviceTier: "default",
    childRunId: run,
    childThreadId: "thread-1",
    ...extra,
  });
const NO_EFFORT = { effort: undefined };
// The locks an install holds once a receipt is bound.
const REVIEWS_LOCK = "ledger.jsonl.reviews.lock.sqlite";
const WRITE_LOCK = "ledger.jsonl.write.lock.sqlite";
const GATE_LOCK = "ledger.jsonl.gates.json.lock.sqlite";
const RETRO_LOCK = "ledger.jsonl.retro.lock.sqlite";
const ALL_LOCKS = [REVIEWS_LOCK, WRITE_LOCK, GATE_LOCK, RETRO_LOCK];
const without = (lock: string) => ALL_LOCKS.filter((name) => name !== lock);
type Locks = { locks?: string[]; junk?: string };
function observed(
  name: string,
  extra: Fields,
  spec: Partial<Case> = {},
  { locks = ALL_LOCKS, junk }: Locks = {},
): Case {
  return {
    name,
    args,
    files: gates,
    env: { AO_LEDGER_CACHE: "0" },
    ledger: bound(),
    prepare({ work }) {
      writeFileSync(join(work, "seen.json"), seen(extra));
      for (const lock of locks) makeLock(join(work, "../home", lock), lock === junk);
    },
    // A defer is compared over the whole directory, Git's and the caches included.
    ...(spec.defers === true ? { strictState: true } : {}),
    ...spec,
  };
}
const OFF = {
  ...gates,
  "assets.yaml": assets.replace("never", "never\n  dispatch:\n    verify: off"),
};
function bound(over: Fields = {}, role = "reviewer"): string {
  const select = { event: "select", worker_run: run, exact_run: true, verified: true, ...over };
  return lines(receipt({ role }), receipt({ role, ...select }));
}
/** A bound receipt whose kind lives on both its rows, not only on the binding. */
function boundAs(kind: Fields, over: Fields = {}): string {
  const select = { event: "select", worker_run: run, exact_run: true, verified: true, ...over };
  return lines(receipt(kind), receipt({ ...kind, ...select }));
}
const ORCHESTRATOR = {
  role: "orchestrator",
  complexity: null,
  risk: null,
  rubric: {
    size: 1,
    uncertainty: 1,
    deps: 1,
    consequences: 1,
    verification: 1,
    coordination: 1,
  },
};
const SHORTHAND = {
  ref: "#12",
  exact_shorthand: true,
  ref_identity: { version: 1, kind: "unverified", item_kind: "unknown", item_id: "12", claim: "" },
};
const RESUMED = [...args, "--resumed"];
const XHIGH = { model: undefined, effort: "xhigh" };
const RETRO = {
  event: "dispatch-hold",
  ts: NOW,
  repo: "r",
  ref: cleanRef(ref),
  run_id: "retro-1",
};
const index = (inputs: string | null) =>
  JSON.stringify({
    [`dispatch-check:r/${ref}`]: {
      gate: "dispatch-check",
      ref: `r/${ref}`,
      reason: "settings-mismatch",
      inputs,
      grants: {},
      retry_after: null,
      followups: [],
    },
  });

await runCases([
  observed("no effort", NO_EFFORT),
  observed("no model", { model: undefined }),
  observed("no provider", { providerInstanceId: undefined }),
  observed("nothing but the turn", {
    providerInstanceId: undefined,
    model: undefined,
    effort: undefined,
    serviceTier: undefined,
  }),
  observed("an executed model only", {
    ...NO_EFFORT,
    model: undefined,
    executedModel: "claude-opus-5-5",
  }),
  observed("the turn from the binding", { ...NO_EFFORT, childRunId: undefined }),
  observed(
    "the worker from the binding",
    { ...NO_EFFORT, childThreadId: undefined },
    { ledger: bound({ worker: "thread-1" }) },
  ),
  observed("an unverified binding", NO_EFFORT, { ledger: bound({ verified: false }) }),
  observed("a legacy binding", NO_EFFORT, {
    ledger: bound({ worker_run: "turn:01", exact_run: false }),
  }),
  observed("an implementer receipt", NO_EFFORT, { ledger: bound({}, "implementer") }),
  observed("the explicit bound turn", NO_EFFORT, { args: [...args, "--worker-run", run] }),
  observed("a worker that is no ID", { childThreadId: "bad id" }),
  observed("the rerun of an unverified check", NO_EFFORT, {
    ledger: lines(receipt()),
    before: args,
  }),
  observed(
    "a resumed mismatch",
    { model: undefined, effort: "xhigh" },
    { args: [...args, "--resumed"], oracleExitCode: 3 },
  ),
  observed(
    "a resumed mismatch whose gate index goes at the lock",
    { model: undefined, effort: "xhigh" },
    { args: [...args, "--resumed"], atGateLock: null, oracleExitCode: 3 },
  ),
  observed(
    "a resumed mismatch whose gate index is replaced at the lock",
    { model: undefined, effort: "xhigh" },
    { args: [...args, "--resumed"], atGateLock: index(null), oracleExitCode: 3 },
  ),
  observed(
    "a repeated resumed mismatch",
    { model: undefined, effort: "xhigh" },
    { args: [...args, "--resumed"], before: [...args, "--resumed"], oracleExitCode: 3 },
  ),
  observed("resumed without a mismatch", NO_EFFORT, { args: RESUMED }),
  // The other receipt kinds that share the replay.
  observed(
    "an orchestrator receipt",
    { ...NO_EFFORT, childRunId: "turn-1" },
    { ledger: boundAs(ORCHESTRATOR, { worker_run: "turn-1" }) },
  ),
  observed(
    "a resumed mismatch with a worker that is no ID",
    { effort: "xhigh", childThreadId: "bad id" },
    { args: RESUMED, oracleExitCode: 3 },
  ),
  // Python's refusals on this route.
  observed("another bound worker", NO_EFFORT, {
    ledger: bound({ worker: "thread-2" }),
    oracleExitCode: 1,
  }),
  observed(
    "a worker that is no ID against the bound one",
    { childThreadId: "bad id" },
    { ledger: bound({ worker: "thread-1" }), oracleExitCode: 1 },
  ),
  observed("another bound turn", NO_EFFORT, {
    ledger: bound({ worker_run: "other" }),
    oracleExitCode: 1,
  }),
  observed(
    "an explicit other turn with no observed one",
    { ...NO_EFFORT, childRunId: undefined },
    { args: [...args, "--worker-run", "other"], oracleExitCode: 1 },
  ),
  observed("a resumed mismatch against another bound turn", XHIGH, {
    args: RESUMED,
    ledger: bound({ worker_run: "other" }),
    oracleExitCode: 1,
  }),
  observed("a resumed mismatch against another bound worker", XHIGH, {
    args: RESUMED,
    ledger: bound({ worker: "thread-2" }),
    oracleExitCode: 1,
  }),
  observed("an explicit turn against the observed one", NO_EFFORT, {
    args: [...args, "--worker-run", "other"],
    oracleExitCode: 1,
  }),
  observed("another receipt context", NO_EFFORT, {
    args: [...args, "--role", "implementer"],
    oracleExitCode: 1,
  }),
  observed("a settings flag beside the file", NO_EFFORT, {
    args: [...args, "--effort", "high"],
    oracleExitCode: 1,
  }),
  observed("the review cap", NO_EFFORT, {
    ledger: bound() + lines(...rounds(3)),
    oracleExitCode: 3,
  }),
  observed("a paused plan", NO_EFFORT, { files: { ...gates, ...paused("item A", "#12") } }),
  // Still Python's.
  observed(
    "a partial observation whose worker is no ID",
    { ...NO_EFFORT, childThreadId: "bad id" },
    { defers: true },
  ),
  observed(
    "an observed turn that is no ID",
    { ...NO_EFFORT, childRunId: "bad turn" },
    {
      defers: true,
      refused: true,
    },
  ),
  observed(
    "a non-resumed effort edit",
    { model: undefined, effort: "low" },
    {
      defers: true,
      oracleExitCode: 3,
    },
  ),
  observed("a binding of another ref", NO_EFFORT, {
    ledger: bound({ ref: cleanRef("github.com/o/r#13") }),
    defers: true,
    refused: true,
  }),
  // As with a complete observation: the bound row names the item of the shorthand itself.
  observed("a bound shorthand receipt", NO_EFFORT, {
    args: args.with(1, "#12"),
    ledger: boundAs(SHORTHAND),
    defers: true,
  }),
  observed("a retro reservation", NO_EFFORT, {
    ledger: bound({}, "implementer") + lines(RETRO),
    defers: true,
  }),
  // An unusable ledger lock: Python asks to restore access, with verification on or off.
  ...(
    [
      ["a partial observation", NO_EFFORT, {}, 1],
      ["a complete observation", {}, {}, 1],
      ["a partial observation with verification off", NO_EFFORT, { files: OFF }, 1],
      ["a turn alone with verification off", { model: undefined }, { files: OFF }, 1],
      ["an implementer replay", NO_EFFORT, { ledger: bound({}, "implementer") }, 1],
      ["a resumed mismatch", XHIGH, { args: RESUMED }, 3],
    ] as const
  ).map(([name, extra, spec, oracleExitCode]) =>
    observed(
      `an unusable write lock under ${name}`,
      extra,
      { ...spec, oracleExitCode },
      { junk: WRITE_LOCK },
    ),
  ),
  ...[REVIEWS_LOCK, GATE_LOCK, RETRO_LOCK].map((lock) =>
    observed(
      `an unusable ${lock}`,
      {},
      { ledger: bound({}, "implementer"), defers: true },
      { junk: lock },
    ),
  ),
  // A replay that would have to create a permanent lock stays Python's, leaving no file.
  ...[REVIEWS_LOCK, WRITE_LOCK].map((lock) =>
    observed(`no ${lock} yet`, NO_EFFORT, { defers: true }, { locks: without(lock) }),
  ),
  // Complete settings, so the `ok` verdict would take the gate lock.
  observed(
    "no gate lock yet",
    { childThreadId: "bad id" },
    { defers: true },
    { locks: without(GATE_LOCK) },
  ),
  // Native before this slice, so it stays answered and creates the locks as orch.py does.
  observed("a complete replay without locks", {}, {}, { locks: [] }),
  observed(
    "no retro lock yet for an implementer",
    NO_EFFORT,
    { ledger: bound({}, "implementer"), defers: true },
    { locks: without(RETRO_LOCK) },
  ),
  observed("an unverified replay needs no gate lock", NO_EFFORT, {}, { locks: without(GATE_LOCK) }),
  observed(
    "a resumed mismatch without a gate lock",
    XHIGH,
    { args: RESUMED, defers: true },
    { locks: without(GATE_LOCK) },
  ),
]);

// Python ignores the entries and holds; the engine leaves it to Python, writing no file.
for (const locks of [ALL_LOCKS, []]) {
  void test(`a gate index that turns invalid at the lock defers, ${locks.length} locks`, () => {
    const base = realpathSync(mkdtempSync("/tmp/partial-bound-index-"));
    try {
      mkdirSync(join(base, "a"));
      const spec = observed("index", XHIGH, { strictState: true }, { locks });
      const box = sandbox(spec, join(base, "a"));
      const gatesFile = join(box.home, "ledger.jsonl.gates.json");
      const before = box.state();
      const argv = RESUMED;
      const env = {
        cwd: box.cwd,
        assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: box.work,
      };
      const hook = { reached: false };
      const beforeGateLock = () => {
        hook.reached = true;
        writeFileSync(gatesFile, '{"x":1}');
      };
      const actual = guardDefer(["dispatch-check", ...argv], () =>
        runDispatchCheck(argv, { ...env, env: box.env }, { beforeGateLock }),
      );
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.equal(hook.reached, locks.length > 0);
      const key = "home/ledger.jsonl.gates.json";
      assert.deepEqual(box.state(), hook.reached ? { ...before, [key]: '{"x":1}' } : before);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

// Both engines wait 30 s for the write lock, then ask to restore access.
void test("a write lock held past the wait", { timeout: 120_000 }, async () => {
  const base = realpathSync(mkdtempSync("/tmp/partial-bound-busy-"));
  const holders: ReturnType<typeof spawn>[] = [];
  try {
    const off = observed("busy", { model: undefined }, { files: OFF });
    const [native, oracle] = ["native", "oracle"].map((name) => {
      mkdirSync(join(base, name));
      return sandbox(off, join(base, name));
    });
    assert.ok(native && oracle);
    for (const box of [native, oracle]) {
      const holder = spawn("python3", ["-c", HOLD, join(box.home, WRITE_LOCK)]);
      holders.push(holder);
      await new Promise((resolve) => holder.stdout.once("data", resolve));
    }
    const [actual, expected] = await Promise.all([
      writer(native, args),
      invoke("python3", [orch, "dispatch-check", ...args], {
        cwd: oracle.cwd,
        env: oracle.env,
        encoding: "utf8",
      }).then(
        () => ({ status: 0, stdout: "", stderr: "" }),
        (error: { code: number; stdout: string; stderr: string }) => ({
          status: error.code,
          stdout: error.stdout,
          stderr: error.stderr,
        }),
      ),
    ]);
    assert.equal(expected.status, 1, expected.stdout);
    assert.deepEqual(actual, expected);
    assert.equal(
      readFileSync(join(native.home, "ledger.jsonl.gates.json"), "utf8"),
      readFileSync(join(oracle.home, "ledger.jsonl.gates.json"), "utf8"),
    );
  } finally {
    for (const holder of holders) holder.kill();
    rmSync(base, { recursive: true, force: true });
  }
});

const invoke = promisify(execFile);
const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const HOLD = `
import sqlite3, sys, time
db = sqlite3.connect(sys.argv[1], isolation_level=None)
db.execute("BEGIN EXCLUSIVE")
print("held", flush=True)
time.sleep(120)
`;
const entry = new URL("./entry.ts", import.meta.url).href;
const script = `
  import {runDispatchCheck} from "${entry}";
  const result=runDispatchCheck(process.argv.slice(1),{cwd:process.cwd(),repoRoot:process.cwd(),assetsPath:process.env.AGENT_ORCHESTRATION_ASSETS,env:process.env});
  if(result.status==="defer") process.exitCode=75;
  else {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode=result.exitCode;
  }
`;
async function writer(box: ReturnType<typeof sandbox>, argv: string[]) {
  try {
    const { stdout, stderr } = await invoke(
      process.execPath,
      ["--input-type=module", "-e", script, "--", ...argv],
      { cwd: box.cwd, env: box.env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
    );
    return { status: 0, stdout, stderr };
  } catch (error) {
    const result = error as { code: number; stdout: string; stderr: string };
    return { status: result.code, stdout: result.stdout, stderr: result.stderr };
  }
}

for (const resumed of [false, true]) {
  void test(`two partial replays of a bound receipt, resumed=${resumed}`, async () => {
    const base = mkdtempSync("/tmp/partial-bound-race-");
    try {
      const argv = resumed ? [...args, "--resumed"] : args;
      const extra = resumed ? { model: undefined, effort: "xhigh" } : NO_EFFORT;
      const [native, oracle] = ["native", "oracle"].map((name) => {
        const dir = join(base, name);
        mkdirSync(dir);
        return sandbox(observed(name, extra), dir);
      });
      assert.ok(native && oracle);
      const results = await Promise.all([writer(native, argv), writer(native, argv)]);
      const expected = [0, 1].map(() => {
        const { status, stdout, stderr } = oracle.python(argv);
        return { status, stdout, stderr };
      });
      assert.deepEqual(results, expected);
      assert.deepEqual(native.state(), oracle.state());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}
