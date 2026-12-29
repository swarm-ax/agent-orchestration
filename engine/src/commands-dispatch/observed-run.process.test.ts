import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  lines,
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
  observed("missing observed run", { childRunId: undefined }, { defers: true, refused: true }),
  observed("invalid observed run", { childRunId: "bad turn" }, { defers: true, refused: true }),
  observed(
    "different prior turn",
    {},
    { ledger: bound("other", true), defers: true, refused: true },
  ),
  observed("historical decoded turn", {}, { ledger: bound("turn:01", false), defers: true }),
  observed(
    "no selection",
    {},
    { args: args.filter((x) => x !== "--selection" && x !== "sel-1"), defers: true, refused: true },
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
          timeout: 30000,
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
async function writer(box: ReturnType<typeof sandbox>) {
  try {
    const { stdout, stderr } = await invoke(
      process.execPath,
      ["--input-type=module", "-e", script, "--", ...args],
      { cwd: box.cwd, env: box.env, encoding: "utf8", timeout: 30000 },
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

for (const ledger of ["active", "empty", "absent"]) {
  void test(`two observed writers with ledger ${ledger}`, async () => {
    const base = mkdtempSync("/tmp/observed-race-");
    try {
      const setup = (name: string) => {
        const dir = join(base, name);
        mkdirSync(dir);
        const archived = ledger !== "active";
        const files = archived
          ? {
              ...gates,
              "ledger.jsonl.archive-0000000000000001": lines(receipt()),
              "ledger.jsonl": "",
            }
          : gates;
        const box = sandbox(
          observed(name, { model: undefined, executedModel: "claude-opus-5-5" }, { files }),
          dir,
        );
        if (ledger === "absent") rmSync(join(box.home, "ledger.jsonl"));
        return box;
      };
      const native = setup("native");
      const oracle = setup("oracle");
      const before = native.state();
      const { status, stdout, stderr } = oracle.python(args);
      const results = await Promise.all([writer(native), writer(native)]);
      const state = native.state();
      if (ledger === "absent") {
        assert.equal(status, 1);
        assert.equal(stdout, "action: pass the same --ref used for select\n");
        assert.equal(stderr, "");
        assert.deepEqual(results, [undefined, undefined]);
        assert.deepEqual(state, before);
        return;
      }
      assert.equal(status, 0, stdout);
      assert.deepEqual(results.filter(Boolean), [{ status, stdout, stderr }]);
      assert.equal(state["home/ledger.jsonl"]?.split('"event":"select"').length, 2);
      assert.deepEqual(state, oracle.state());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}
