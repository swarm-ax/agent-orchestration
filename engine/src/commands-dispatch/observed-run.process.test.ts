import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  lines,
  makeLock,
  paused,
  rounds,
  NOW,
  receipt,
  ref,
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
const seen = (extra: Fields = {}) =>
  JSON.stringify({
    providerInstanceId: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    serviceTier: "default",
    childRunId: run,
    childThreadId: "thread-1",
    ...extra,
  });
function observed(name: string, extra: Fields = {}, spec: Partial<Case> = {}): Case {
  return {
    name,
    args,
    files: gates,
    env: { AO_LEDGER_CACHE: "0" },
    prepare({ work }) {
      writeFileSync(join(work, "seen.json"), seen(extra));
    },
    ...spec,
  };
}
const bound = (worker_run: string, exact_run: boolean) =>
  lines(receipt(), receipt({ event: "select", worker_run, exact_run }));
const cases = [
  observed("complete observed replay", {}, { ledger: bound(run, true) }),
  observed("real replay with thread", {}, { before: args }),
  observed("run from bound thread", { childRunId: undefined }, { ledger: bound(run, true) }),
  observed(
    "thread and run from binding",
    { childRunId: undefined, childThreadId: undefined },
    {
      ledger: lines(
        receipt(),
        receipt({ event: "select", worker_run: run, worker: "thread-1", exact_run: true }),
      ),
    },
  ),
  observed(
    "different worker before turn conflict",
    {},
    {
      ledger: lines(
        receipt(),
        receipt({ event: "select", worker_run: "other", worker: "thread-2", exact_run: true }),
      ),
    },
  ),
  observed(
    "explicit turn conflicts with observed",
    {},
    { args: [...args, "--worker-run", "other"] },
  ),
  observed(
    "explicit turn conflicts with binding",
    { childRunId: undefined },
    { args: [...args, "--worker-run", "other"], ledger: bound(run, true) },
  ),
  observed("decoded hint for first bind", {}, { args: [...args, "--worker-run", "turn:01"] }),
  observed(
    "legacy replay without observed run",
    { childRunId: undefined },
    { ledger: bound("turn:01", false) },
  ),
  observed(
    "ambiguous legacy spelling",
    {},
    { ledger: bound("turn:01", false) + lines({ event: "select", run_id: "turn%3A01", ts: NOW }) },
  ),
  observed(
    "telemetry cannot shadow a historical spelling",
    {},
    {
      ledger:
        bound("turn:01", false) +
        lines({ event: "runtime-evidence", run_id: "turn%3A01", ts: NOW }),
    },
  ),
  observed(
    "gate can shadow a historical spelling",
    {},
    { ledger: bound("turn:01", false) + lines({ event: "gate", run_id: "turn%3A01", ts: NOW }) },
  ),
  observed(
    "archived legacy binding",
    {},
    {
      files: {
        ...gates,
        "ledger.jsonl.archive-0000000000000001": bound("turn:01", false),
        "ledger.jsonl": "",
      },
    },
  ),
  observed(
    "incomplete archive alias evidence",
    {},
    {
      ledger: bound("turn:01", false),
      files: {
        ...gates,
        "ledger.jsonl.archive-0000000000000001": lines({
          event: "gate",
          run_id: "turn%3A01",
          ts: NOW,
        }),
      },
      defers: true,
    },
  ),
  observed("exact plain spelling blocks alias", {}, { ledger: bound("turn:01", true) }),
  observed(
    "legacy adoption includes the bound worker in the T3 advisory",
    { childThreadId: undefined, serviceTier: null },
    {
      ledger: lines(
        receipt(),
        receipt({
          event: "select",
          worker_run: "turn:01",
          worker: "worker with spaces",
          exact_run: false,
        }),
      ),
      oracleOutput: pythonRegex(
        String.raw`dispatch-check: unverified \(service_tier\)\nadvisory: .*"childRunId": "turn%253A01", "childThreadId": "worker with spaces"\}\nrecorded turn: turn:01;`,
      ),
    },
  ),
  observed(
    "legacy adoption accepts an observation with a worker when the bound worker is empty",
    {},
    {
      ledger: lines(
        receipt(),
        receipt({ event: "select", worker_run: "turn:01", worker: "", exact_run: false }),
      ),
      oracleOutput: pythonRegex(String.raw`dispatch-check: ok\nrecorded turn: turn:01;`),
    },
  ),
  observed(
    "legacy adoption defers for a non-ASCII bound worker",
    { childThreadId: undefined },
    {
      ledger: lines(
        receipt(),
        receipt({ event: "select", worker_run: "turn:01", worker: "équipe", exact_run: false }),
      ),
      defers: true,
    },
  ),
  observed(
    "no effort on replay",
    { effort: undefined },
    {
      ledger: bound(run, true),
      // A partial replay is answered only where the permanent locks already exist.
      prepare({ work }) {
        writeFileSync(join(work, "seen.json"), seen({ effort: undefined }));
        for (const name of ["reviews", "write", "gates.json"])
          makeLock(join(work, "../home", `ledger.jsonl.${name}.lock.sqlite`));
      },
    },
  ),
  observed("first observed binding preserves escape spelling"),
  observed("first observed binding omits an invalid worker", { childThreadId: "not an id" }),
  observed("first observed binding uses executed model", {
    model: undefined,
    executedModel: "claude-opus-5-5",
  }),
  observed("first observed binding reports missing effort", { effort: undefined }),
  observed(
    "first observed implementer binding",
    { effort: undefined },
    { ledger: lines(receipt({ role: "implementer" })) },
  ),
  observed(
    "invalid worker on an unverified binding",
    { childThreadId: "bad id", effort: undefined },
    { defers: true },
  ),
  observed("missing observed run", { childRunId: undefined }, { refused: true }),
  observed("invalid observed run", { childRunId: "bad turn" }, { defers: true, refused: true }),
  observed("different prior turn", {}, { ledger: bound("other", true) }),
  observed("historical decoded turn", {}, { ledger: bound("turn:01", false) }),
  observed(
    "historical decoded turn across repositories",
    {},
    { ledger: bound("turn:01", false), repoName: "s" },
  ),
  observed(
    "no selection",
    {},
    {
      args: args.filter((x) => x !== "--selection" && x !== "sel-1"),
      oracleExitCode: 2,
      oracleOutput: pythonRegex(String.raw`^\Z`),
      oracleStderr:
        "usage: orch.py dispatch-check [options] [--repo-dir DIR]\n" +
        "orch.py dispatch-check: error: one of the arguments --selection --expected is required\n",
    },
  ),
];
await runCases(cases);
for (const spec of cases.filter((item) => item.defers === true)) {
  void test(`observed fallback matches Python for ${spec.name}`, () => {
    const base = mkdtempSync("/tmp/observed-fallback-");
    try {
      const [native, oracle] = ["native", "oracle"].map((name) => {
        const dir = join(base, name);
        mkdirSync(dir);
        return sandbox(spec, dir);
      });
      assert.ok(native && oracle && spec.args);
      const actual = spawnSync(
        process.execPath,
        [new URL("../cli.ts", import.meta.url).pathname, "dispatch-check", ...spec.args],
        {
          cwd: native.cwd,
          env: { ...native.env, AO_ENGINE: "ts" },
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        },
      );
      const expected = oracle.python(spec.args);
      assert.equal(actual.status, expected.status);
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.deepEqual(native.state(), oracle.state());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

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
async function writer(box: ReturnType<typeof sandbox>, argv = args) {
  try {
    const { stdout, stderr } = await invoke(
      process.execPath,
      ["--input-type=module", "-e", script, "--", ...argv],
      { cwd: box.cwd, env: box.env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
    );
    return { status: 0, stdout, stderr };
  } catch (error) {
    const result = error as { code: number; stdout: string; stderr: string };
    assert.equal(result.code, 75, String(error));
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
    return undefined;
  }
}

for (const ledger of ["active", "empty", "absent", "explicit", "replay"]) {
  void test(`two observed writers with ledger ${ledger}`, async () => {
    const base = mkdtempSync("/tmp/observed-race-");
    try {
      const setup = (name: string) => {
        const dir = join(base, name);
        mkdirSync(dir);
        const archived = ledger !== "active" && ledger !== "replay";
        const files = archived
          ? {
              ...gates,
              "ledger.jsonl.archive-0000000000000001": lines(receipt()),
              "ledger.jsonl": "",
            }
          : gates;
        const box = sandbox(
          ledger === "replay"
            ? observed(name, { childRunId: undefined }, { ledger: bound(run, true) })
            : observed(
                name,
                ledger === "explicit" ? {} : { model: undefined, executedModel: "claude-opus-5-5" },
                { files },
              ),
          dir,
        );
        if (ledger === "absent" || ledger === "explicit") rmSync(join(box.home, "ledger.jsonl"));
        return box;
      };
      const native = setup("native");
      const oracle = setup("oracle");
      const before = native.state();
      const argv = ledger === "explicit" ? [...args, "--worker-run", run] : args;
      const { status, stdout, stderr } = oracle.python(argv);
      const results = await Promise.all([writer(native, argv), writer(native, argv)]);
      const state = native.state();
      if (ledger === "absent" || ledger === "explicit") {
        assert.equal(status, 1);
        assert.equal(stdout, "action: pass the same --ref used for select\n");
        assert.equal(stderr, "");
        assert.deepEqual(results, [undefined, undefined]);
        assert.deepEqual(state, before);
        return;
      }
      // The writer that loses the bind replays the receipt the other one bound.
      const second = oracle.python(argv);
      assert.deepEqual(results, [
        { status, stdout, stderr },
        { status: second.status, stdout: second.stdout, stderr: second.stderr },
      ]);
      if (ledger !== "replay") {
        assert.equal(status, 0, stdout);
        assert.equal(state["home/ledger.jsonl"]?.split('"event":"select"').length, 2);
      }
      assert.deepEqual(state, oracle.state());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

const direct = [
  ...args.filter((value) => !["--selection", "sel-1"].includes(value)),
  "--expected",
  "claude:claude-opus-5-5@high",
];
const localDirect = direct.map((value) => (value === ref ? "topic" : value));
const plainLocal = ["--ref", "topic", "--expected", "claude:claude-opus-5-5@high", "--now", NOW];

void test("observed without selection", () =>
  runCases([
    observed("ignores the observed turn", {}, { args: direct, ledger: "", strictState: true }),
    observed(
      "plain expected settings after an observed dispatch",
      {},
      {
        args: plainLocal,
        before: localDirect,
        ledger: "",
      },
    ),
    observed(
      "observed dispatch after plain expected settings",
      {},
      {
        args: localDirect,
        before: plainLocal,
        ledger: "",
      },
    ),
    observed(
      "local work without a receipt",
      { executedModel: "claude-opus-5-5" },
      { args: direct.map((v) => (v === ref ? "topic" : v)), ledger: "" },
    ),
    observed(
      "incomplete settings omit the observed turn",
      { effort: undefined },
      { args: direct, ledger: "" },
    ),
    observed(
      "a held dispatch",
      {},
      {
        args: direct,
        before: direct.map((v) => (v.endsWith("@high") ? v.replace("@high", "@low") : v)),
        oracleExitCode: 0,
      },
    ),
    observed(
      "no turn or tier",
      { childRunId: undefined, serviceTier: undefined },
      { args: direct, ledger: "" },
    ),
    observed(
      "explicit reviewer",
      {},
      { args: [...direct, "--role", "reviewer"], ledger: lines(...rounds(2)) },
    ),
    observed("capped", {}, { args: direct, ledger: lines(...rounds(3)) }),
    observed(
      "explicit reviewer at the cap",
      {},
      {
        args: [...direct, "--role", "reviewer"],
        ledger: lines(...rounds(3)),
      },
    ),
    observed("paused", {}, { args: direct, files: paused("item A", "#12") }),
    observed(
      "generated item",
      {},
      {
        args: direct.map((v) => (v === ref ? "i-01234567" : v)),
        files: {
          "plans/p.md": paused("item A")["plans/p.md"]?.replace("| ID |", "| Task |") ?? "",
        },
        defers: true,
      },
    ),
    observed("mismatch", { effort: "low" }, { args: direct, defers: true, refused: true }),
  ]));
for (const archived of [false, true]) {
  void test(`concurrent direct dispatch without active ledger, archived=${archived}`, async () => {
    const base = mkdtempSync("/tmp/observed-direct-");
    try {
      const setup = (name: string) => {
        const dir = join(base, name);
        mkdirSync(dir);
        const box = sandbox(
          observed(
            name,
            {},
            {
              files: archived ? { "ledger.jsonl.archive-0000000000000001": lines(receipt()) } : {},
            },
          ),
          dir,
        );
        rmSync(join(box.home, "ledger.jsonl"));
        return box;
      };
      const native = setup("native");
      const oracle = setup("oracle");
      const before = native.state();
      const results = await Promise.all([writer(native, direct), writer(native, direct)]);
      if (archived) {
        assert.deepEqual(results, [undefined, undefined]);
        assert.deepEqual(native.state(), before);
        return;
      }
      const expected = [0, 1].map(() => {
        const { status, stdout, stderr } = oracle.python(direct);
        return { status, stdout, stderr };
      });
      assert.deepEqual(results, expected);
      assert.deepEqual(native.state(), oracle.state());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}
