// A partial observation, or one whose worker is no ID, on a receipt that already has its `select`
// row, against orch.py (B11b).
//
// Answered: the replay's verdict (`ok` or `unverified`), the `mismatch` hold of `--resumed`, and
// each refusal Python gives on this route (worker and orchestrator receipts): another worker, another turn, an explicit turn against
// the observed one, the receipt's context, the review cap and a paused plan.
// Deferred unchanged: a partial observation whose worker is no ID (its advisory repeats the worker),
// an observed turn that is no ID, a non-resumed effort edit, a binding of another ref, a retro
// reservation, a bound shorthand receipt, a gate index that turns invalid at the gate lock.
// Never: a pass where Python refuses, or any write by a deferred call.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  lines,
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
function observed(name: string, extra: Fields, spec: Partial<Case> = {}): Case {
  return {
    name,
    args,
    files: gates,
    env: { AO_LEDGER_CACHE: "0" },
    ledger: bound(),
    prepare({ work }) {
      writeFileSync(join(work, "seen.json"), seen(extra));
    },
    ...spec,
  };
}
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
]);

// Python ignores the entries and holds; the engine leaves it to Python, writing no row or gate.
void test("a resumed mismatch whose gate index turns invalid at the lock defers", () => {
  const base = realpathSync(mkdtempSync("/tmp/partial-bound-index-"));
  try {
    mkdirSync(join(base, "a"));
    const box = sandbox(observed("index", { model: undefined, effort: "xhigh" }), join(base, "a"));
    const gatesFile = join(box.home, "ledger.jsonl.gates.json");
    const ledger = readFileSync(join(box.home, "ledger.jsonl"), "utf8");
    const argv = [...args, "--resumed"];
    const env = {
      cwd: box.cwd,
      assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
      repoRoot: box.work,
    };
    const beforeGateLock = () => writeFileSync(gatesFile, '{"x":1}');
    const actual = guardDefer(["dispatch-check", ...argv], () =>
      runDispatchCheck(argv, { ...env, env: box.env }, { beforeGateLock }),
    );
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(readFileSync(gatesFile, "utf8"), '{"x":1}');
    assert.equal(readFileSync(join(box.home, "ledger.jsonl"), "utf8"), ledger);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

const invoke = promisify(execFile);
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
      { cwd: box.cwd, env: box.env, encoding: "utf8", timeout: 30000 },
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
