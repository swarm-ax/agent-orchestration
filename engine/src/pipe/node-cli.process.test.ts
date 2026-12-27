import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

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
        timeout: 15000,
      },
    );
    assert.ifError(error);
    return { status, stdout, stderr };
  }
  return {
    run,
    isolated: { PATH: home, AO_ENGINE: "ts" },
    workers: () => readFileSync(trace, "utf8"),
  };
}

for (const batch of [false, true]) {
  const command = batch ? "pipe batch" : "pipe";
  void test(command + " runs severity without Python or bridge only on explicit opt-in", (t) => {
    const { run, isolated, workers } = fixture(t);
    const python = run(batch, "severity");
    assert.equal(python.status, 0, python.stderr);
    assert.ok(python.stdout.includes("P0:"));
    assert.equal(workers(), "");
    assert.deepEqual(run(batch, "severity", isolated), python);
    assert.equal(workers(), "ts");
    assert.deepEqual(run(batch, "severity", { AO_ENGINE: "python" }), python);
    assert.equal(workers(), "");
    assert.deepEqual(run(batch, "severity", { AO_ENGINE: "hybrid" }), python);
    assert.equal(workers(), "");
  });
}

void test("pipe keeps Python diagnostics and bypasses the worker for unknown and keyed steps", (t) => {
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
  assert.equal(workers(), "");
});

void test("pipe batch falls back on defer and stops on a lost worker reply", (t) => {
  const { run, workers } = fixture(t);
  const python = run(true, "severity --unknown");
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
  assert.equal(workers(), "ts");
});
