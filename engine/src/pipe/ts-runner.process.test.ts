import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { executePipe } from "./executor.ts";
import { pipeFixture } from "./pipe-parity-fixture.fixture.ts";

void test("unknown pipe command preserves Python argparse streams and stops downstream work", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pipe-ts-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH };
  const spec = {
    steps: [
      { id: "bad", operation: "unknown-pipe-command" },
      { id: "next", operation: "check", after: ["bad"] },
    ],
  };
  const python = executePipe(spec, { env, backend: "python" });
  assert.equal(python.exitCode, 2);
  const step = python.steps[0];
  assert.ok(step?.status === "failed");
  assert.equal(step.stdout, "");
  assert.ok(step.stderr.startsWith("usage: "));
  assert.ok(step.stderr.includes("unknown-pipe-command"));
  assert.equal(python.steps[1]?.status, "skipped");
  const candidate = executePipe(spec, { env });
  assert.deepEqual(candidate, python);
});

void test("the default pipe runs help and keyed help without Python", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pipe-ts-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH };
  const isolated = { HOME: home, PATH: home };
  const spec = { steps: [{ id: "help", operation: "item", args: { help: true } }] };
  const python = executePipe(spec, { env, backend: "python" });
  assert.equal(python.exitCode, 0);
  assert.deepEqual(executePipe(spec, { env: isolated }), python);
  assert.deepEqual(executePipe(spec, { env: { ...isolated, AO_ENGINE: "hybrid" } }), python);
  for (const pin of [{ AO_ENGINE: "python" }, { AO_DAEMON_BACKEND: "python" }])
    assert.equal(executePipe(spec, { env: { ...isolated, ...pin } }).exitCode, 1);

  const refuseWorker = 'if (process.argv[2] === "--rpc-worker") process.exit(99);';
  const noWorkerEnv = {
    ...env,
    NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(refuseWorker),
  };
  const fallback = executePipe(spec, {
    env: noWorkerEnv,
    idempotencyKey: "pipe-test",
    backend: "python",
  });
  assert.equal(fallback.exitCode, 0);
  // A pinned Python engine still bypasses the TS worker and reaches Python.
  assert.deepEqual(
    executePipe(spec, {
      env: { ...noWorkerEnv, AO_ENGINE: "python" },
      idempotencyKey: "pipe-test",
    }),
    fallback,
  );
  // The default pipe answers keyed help in the TS worker with no Python.
  const keyed = { env, idempotencyKey: "pipe-test" };
  assert.deepEqual(executePipe(spec, keyed), fallback);
  assert.deepEqual(executePipe(spec, { ...keyed, env: isolated }), fallback);
});

void test("a killed worker reports check history without retrying or duplicating a write", (t) => {
  const step = {
    steps: [
      {
        id: "save",
        operation: "log",
        args: {
          argv: ["--event", "friction", "--repo", "fixture", "--ref", "fixture", "--note", "once"],
        },
      },
    ],
  };

  // Worker dies before writing: reports check history, leaves ledger absent, never falls back.
  const dieBefore = `import { appendFileSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      appendFileSync(process.env.WORKER_TRACE, "1");
      process.exit(99);
    }`;
  const fxBefore = pipeFixture(t, { assetsYaml: "providers: {}\n", replyHook: dieBefore });
  const beforeRes = executePipe(step, {
    env: { ...fxBefore.env, AO_ALLOW_PYTHON: undefined },
    idempotencyKey: "killed-before",
  });
  assert.equal(beforeRes.ok, false);
  assert.equal(beforeRes.exitCode, 1);
  assert.equal(beforeRes.haltedAt, "save");
  assert.equal(beforeRes.steps[0]?.status, "failed");
  assert.equal(beforeRes.steps[0].stderr, "action: check history before retrying the step");
  assert.equal(fxBefore.workerSpawns(), 1);
  assert.equal(fxBefore.pySpawns(), "");
  assert.equal(existsSync(join(fxBefore.home, "ledger.jsonl")), false);

  // Worker dies after an effect before replying: never retries or invokes Python (no duplicate).
  const dieAfter = `import { appendFileSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      appendFileSync(process.env.WORKER_TRACE, "1");
      appendFileSync(process.env.EFFECT_TRACE, "w");
      process.exit(99);
    }`;
  const fxAfter = pipeFixture(t, { assetsYaml: "providers: {}\n", replyHook: dieAfter });
  const effectTrace = join(fxAfter.home, "effect-trace");
  writeFileSync(effectTrace, "");
  const afterRes = executePipe(step, {
    env: { ...fxAfter.env, AO_ALLOW_PYTHON: undefined, EFFECT_TRACE: effectTrace },
    idempotencyKey: "killed-after",
  });
  assert.equal(afterRes.ok, false);
  assert.equal(afterRes.exitCode, 1);
  assert.equal(afterRes.steps[0]?.status, "failed");
  assert.equal(afterRes.steps[0].stderr, "action: check history before retrying the step");
  assert.equal(fxAfter.workerSpawns(), 1);
  assert.equal(fxAfter.pySpawns(), "");
  assert.equal(readFileSync(effectTrace, "utf8"), "w");
});

void test("a known command's usage error retains both streams without Python", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pipe-ts-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const spec = { steps: [{ id: "missing", operation: "snapshot" }] };
  const env = { HOME: home, PATH: process.env.PATH };
  const python = executePipe(spec, { env, backend: "python" });
  assert.equal(python.exitCode, 2);
  assert.deepEqual(executePipe(spec, { env: { HOME: home, PATH: home } }), python);
});
