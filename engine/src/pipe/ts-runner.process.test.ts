import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { executePipe } from "./executor.ts";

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

void test("the default pipe runs help without Python and keeps keyed help on Python", (t) => {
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
  const keyed = {
    env: {
      ...env,
      NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(refuseWorker),
    },
    idempotencyKey: "pipe-test",
  };
  const fallback = executePipe(spec, { ...keyed, backend: "python" });
  assert.equal(fallback.exitCode, 0);
  assert.deepEqual(executePipe(spec, keyed), fallback);
  assert.equal(executePipe(spec, { ...keyed, env: isolated }).exitCode, 1);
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
