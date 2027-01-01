import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "node-pipe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const name of ["src", "contracts", "package.json"])
    symlinkSync(new URL("../../" + name, import.meta.url), join(home, name));
  const trace = join(home, "workers");
  const hook = `import { appendFileSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      appendFileSync(process.env.TRACE, process.env.AO_ENGINE ?? "unset");
      if (process.env.LOST) process.exit(0);
    }`;
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    AO_ENGINE: "python",
    TRACE: trace,
    NODE_OPTIONS:
      "--preserve-symlinks --preserve-symlinks-main --import=data:text/javascript," +
      encodeURIComponent(hook),
  };
  function run(
    batch: boolean,
    operation: string,
    options: NodeJS.ProcessEnv = {},
    flags: string[] = [],
  ) {
    writeFileSync(trace, "");
    const step = { id: "one", operation };
    const spec = join(home, "spec.json");
    writeFileSync(spec, JSON.stringify({ steps: [step] }));
    const entry = options.PATH === home ? join(home, "src", "cli.ts") : cli;
    const args = batch ? ["batch"] : [spec];
    const { status, stdout, stderr, error } = spawnSync(
      process.execPath,
      [entry, "pipe", ...args, ...flags],
      {
        cwd: home,
        env: { ...env, ...options },
        encoding: "utf8",
        input: JSON.stringify(step) + "\n",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
    );
    assert.ifError(error);
    return { status, stdout, stderr };
  }
  return {
    run,
    home,
    isolated: { PATH: home, AO_ENGINE: undefined },
    workers: () => readFileSync(trace, "utf8"),
  };
}

for (const batch of [false, true]) {
  const command = batch ? "pipe batch" : "pipe";
  void test(command + " runs severity without Python or bridge unless it is rolled back", (t) => {
    const { run, isolated, workers } = fixture(t);
    const python = run(batch, "severity");
    assert.equal(python.status, 0, python.stderr);
    assert.ok(python.stdout.includes("P0:"));
    assert.equal(workers(), "");
    assert.deepEqual(run(batch, "severity", isolated), python);
    assert.equal(workers(), "unset");
    for (const AO_ENGINE of ["ts", "hybrid"]) {
      assert.deepEqual(run(batch, "severity", { ...isolated, AO_ENGINE }), python);
      assert.equal(workers(), AO_ENGINE);
    }
    for (const pin of [
      { AO_ENGINE: "python" },
      { AO_ENGINE: undefined, AO_DAEMON_BACKEND: "python" },
      { AO_ENGINE: "ts", AO_DAEMON_BACKEND: "python" },
    ]) {
      assert.deepEqual(run(batch, "severity", pin), python);
      assert.equal(workers(), "");
    }
  });
}

void test("pipe keeps Python diagnostics for unknown steps and runs keyed help in the TS worker", (t) => {
  const { run, workers } = fixture(t);
  const ts = { AO_ENGINE: "ts" };
  const unknown = run(false, "unknown-pipe-command");
  assert.equal(unknown.status, 2);
  assert.ok(unknown.stdout.includes("usage: "));
  assert.deepEqual(run(false, "unknown-pipe-command", ts), unknown);
  assert.equal(workers(), "");
  const key = ["--idempotency-key", "demo"];
  const keyed = run(true, "item --help", {}, key);
  assert.equal(keyed.status, 0);
  assert.deepEqual(run(true, "item --help", ts, key), keyed);
  assert.equal(workers(), "ts");
});

void test("pipe batch falls back on defer and stops on a lost worker reply", (t) => {
  const { run, workers } = fixture(t);
  const python = run(true, "severity --unknown");
  assert.ok((python.stdout + python.stderr).includes("unrecognized arguments: --unknown"));
  assert.equal(python.status, 2);
  assert.deepEqual(run(true, "severity --unknown", { AO_ENGINE: "ts" }), python);
  assert.equal(workers(), "ts");
  const lost = run(true, "severity", { AO_ENGINE: "ts", LOST: "1" });
  assert.equal(lost.status, 1);
  assert.ok(lost.stdout.includes("check history"));
  assert.equal(workers(), "ts");
});

void test("pipe preserves known usage errors without Python", (t) => {
  const { run, isolated, workers } = fixture(t);
  const python = run(false, "snapshot");
  assert.equal(python.status, 2);
  assert.deepEqual(run(false, "snapshot", isolated), python);
  assert.equal(workers(), "unset");
});

for (const batch of [false, true]) {
  const command = batch ? "pipe batch" : "pipe";
  void test(command + " respects Python runtime pins before starting a worker", (t) => {
    const { run, home, workers, isolated } = fixture(t);
    const assets = "custom.yaml";
    const ts = { AO_ENGINE: "ts" };
    const override = { AGENT_ORCHESTRATION_ASSETS: assets };
    const config = join(home, ".config", "agent-orchestration");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "assets.yaml"), "preferences:\n  runtime:\n    engine: python\n");
    const python = run(batch, "severity");
    assert.equal(python.status, 0);
    assert.deepEqual(run(batch, "severity", ts), python);
    assert.equal(workers(), "");
    writeFileSync(
      join(home, assets),
      "preferences:\n  runtime:\n    slice_overrides:\n      severity: python\n",
    );
    assert.deepEqual(run(batch, "severity", { ...ts, ...override }), python);
    assert.equal(workers(), "");
    const help = run(batch, "item --help", override);
    assert.equal(help.status, 0);
    assert.deepEqual(run(batch, "item --help", { ...isolated, ...override }), help);
    assert.equal(workers(), "unset");
  });
}

for (const flag of ["--assets custom.yaml", "--assets=custom.yaml"]) {
  void test("pipe checks the step's relative " + flag, (t) => {
    const { run, home, workers } = fixture(t);
    writeFileSync(join(home, "custom.yaml"), "preferences:\n  runtime:\n    engine: python\n");
    const operation = "severity " + flag;
    const python = run(false, operation);
    assert.equal(python.status, 0);
    assert.deepEqual(run(false, operation, { AO_ENGINE: "ts" }), python);
    assert.equal(workers(), "");
  });
}

for (const operation of ["classify", "classify --size 1", "scope"]) {
  void test("pipe preserves forced Python usage colors for " + operation, (t) => {
    const { run, workers, isolated } = fixture(t);
    const color = { FORCE_COLOR: "1" };
    const python = run(true, operation, color);
    assert.equal(python.status, 2);
    assert.deepEqual(run(true, operation, { ...color, AO_ENGINE: "ts" }), python);
    assert.equal(workers(), "");
    const plain = { ...color, NO_COLOR: "1", NODE_NO_WARNINGS: "1" };
    const expected = run(true, operation, plain);
    assert.equal(expected.status, 2);
    assert.deepEqual(run(true, operation, { ...plain, ...isolated }), expected);
    assert.equal(workers(), "unset");
  });
}
