import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { executePipe } from "./executor.ts";
import { pipeFixture } from "./pipe-parity-fixture.fixture.ts";
import { defaultRunner } from "./step-runner.ts";

void test("AO_ALLOW_PYTHON=0 blocks Python fallback before effects and keeps hybrid/python working when unset", (t) => {
  const deferHook = `import { appendFileSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      appendFileSync(process.env.WORKER_TRACE, "1");
      process.stdout.write('{"status":"defer"}\\n');
      process.exit(0);
    }`;
  const fx = pipeFixture(t, { replyHook: deferHook });
  const twoSteps = {
    steps: [
      { id: "first", operation: "severity" },
      { id: "second", operation: "check", after: ["first"] },
    ],
  };

  // Explicit python backend blocked before any spawn.
  const byBackend = executePipe(twoSteps, { env: fx.env, backend: "python" });
  assert.equal(byBackend.exitCode, 1);
  assert.equal(byBackend.steps[0]?.status, "failed");
  assert.ok(byBackend.steps[0].stderr.startsWith("error: "));
  assert.ok(byBackend.steps[0].stderr.includes("\naction: AO_ALLOW_PYTHON=0 "));
  assert.equal(byBackend.steps[1]?.status, "skipped");
  assert.equal(fx.workerSpawns(), 0);
  assert.equal(fx.pySpawns(), "");

  // AO_ENGINE=python pin blocked before any spawn.
  const byPin = executePipe(twoSteps, { env: { ...fx.env, AO_ENGINE: "python" } });
  assert.equal(byPin.exitCode, 1);
  assert.equal(byPin.steps[0]?.status, "failed");
  assert.ok(byPin.steps[0].stderr.startsWith("error: "));
  assert.ok(byPin.steps[0].stderr.includes("\naction: AO_ALLOW_PYTHON=0 "));
  assert.equal(byPin.steps[1]?.status, "skipped");
  assert.equal(fx.workerSpawns(), 0);
  assert.equal(fx.pySpawns(), "");

  // Unknown command blocked before any spawn.
  const unknown = executePipe(
    { steps: [{ id: "u", operation: "unknown-pipe-cmd" }] },
    { env: fx.env },
  );
  assert.equal(unknown.exitCode, 1);
  assert.equal(unknown.steps[0]?.status, "failed");
  assert.ok(unknown.steps[0].stderr.startsWith("error: "));
  assert.ok(unknown.steps[0].stderr.includes("\naction: AO_ALLOW_PYTHON=0 "));
  assert.equal(fx.workerSpawns(), 0);
  assert.equal(fx.pySpawns(), "");

  // Exact defer sentinel blocked before Python re-entry.
  const deferred = executePipe(twoSteps, { env: fx.env });
  assert.equal(deferred.exitCode, 1);
  assert.equal(deferred.steps[0]?.status, "failed");
  assert.ok(deferred.steps[0].stderr.startsWith("error: step deferred to Python\n"));
  assert.ok(deferred.steps[0].stderr.includes("\naction: AO_ALLOW_PYTHON=0 "));
  assert.equal(deferred.steps[1]?.status, "skipped");
  assert.equal(fx.workerSpawns(), 1);
  assert.equal(fx.pySpawns(), "");

  // hybrid and python still fall back to Python when AO_ALLOW_PYTHON is unset.
  for (const engine of ["hybrid", "python"]) {
    fx.resetTraces();
    const rollback = executePipe(
      { steps: [{ id: "s", operation: "severity" }] },
      { env: { ...fx.env, AO_ALLOW_PYTHON: undefined, AO_ENGINE: engine } },
    );
    assert.equal(rollback.exitCode, 99, engine);
    assert.ok(fx.pySpawns().includes("--cli severity"), engine);
  }
});

void test("sentinel re-entry: exact defer passes remaining deadline; non-exact never spawns Python", (t) => {
  const pyOk = `#!/bin/sh
echo "$*" >> "$PY_TRACE"
echo "python-ran"
exit 0
`;
  const pySlow = `#!/bin/sh
echo "$*" >> "$PY_TRACE"
/bin/sleep 2
echo "python-ran"
exit 0
`;
  // Exact defer with plenty of budget re-enters python3 marker.
  const okHook = `import { appendFileSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      appendFileSync(process.env.WORKER_TRACE, "1");
      process.stdout.write('{"status":"defer"}\\n');
      process.exit(0);
    }`;
  const fxOk = pipeFixture(t, { replyHook: okHook, pythonScript: pyOk });
  const pyTraceOk = join(fxOk.home, "python-spawns");
  const envOk = { ...fxOk.env, AO_ALLOW_PYTHON: undefined, PY_TRACE: pyTraceOk };
  const ran = defaultRunner(["severity"], envOk, 2000);
  assert.equal(ran.exitCode, 0);
  assert.equal(ran.stdout, "python-ran\n");
  assert.equal(fxOk.workerSpawns(), 1);
  assert.ok(fxOk.pySpawns().includes("--cli severity"));

  // Exact defer after worker burns most of the budget passes reduced remaining deadline -> 124.
  const slowHook = `import { appendFileSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      appendFileSync(process.env.WORKER_TRACE, "1");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      process.stdout.write('{"status":"defer"}\\n');
      process.exit(0);
    }`;
  const fxSlow = pipeFixture(t, { replyHook: slowHook, pythonScript: pySlow });
  const pyTraceSlow = join(fxSlow.home, "python-spawns");
  const envSlow = { ...fxSlow.env, AO_ALLOW_PYTHON: undefined, PY_TRACE: pyTraceSlow };
  const timedOut = defaultRunner(["severity"], envSlow, 400);
  assert.equal(timedOut.exitCode, 124);
  assert.ok(timedOut.stderr.includes("timed out"));
  assert.equal(fxSlow.workerSpawns(), 1);

  // Non-exact sentinels and non-zero exits never spawn Python.
  for (const [stdout, code] of [
    ['{"status":"defer"}', 0],
    [' {"status":"defer"}\n', 0],
    ['{"status":"defer","extra":1}\n', 0],
    ['{"status":"defer"}\n', 1],
  ] as const) {
    const badHook = `import { appendFileSync } from "node:fs";
      if (process.argv[2] === "--rpc-worker") {
        appendFileSync(process.env.WORKER_TRACE, "1");
        process.stdout.write(${JSON.stringify(stdout)});
        process.exit(${code});
      }`;
    const fxBad = pipeFixture(t, { replyHook: badHook });
    const res = defaultRunner(["severity"], fxBad.env, 2000);
    assert.equal(res.exitCode, 1, JSON.stringify([stdout, code]));
    assert.ok(res.stderr.includes("check history"));
    assert.equal(fxBad.pySpawns(), "");
    assert.equal(fxBad.workerSpawns(), 1);
  }

  // Exit-code mapping: -32602 with string data -> exit 2 stderr; status 3 -> exit 3 verbatim.
  const errHook = `import { appendFileSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      appendFileSync(process.env.WORKER_TRACE, "1");
      process.stdout.write(process.env.REPLY + "\\n");
      process.exit(0);
    }`;
  const fxMap = pipeFixture(t, { replyHook: errHook });
  const usage = defaultRunner(
    ["severity"],
    {
      ...fxMap.env,
      REPLY:
        '{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"Invalid params","data":"usage: bad\\n"}}',
    },
    2000,
  );
  assert.deepEqual(usage, { exitCode: 2, stdout: "", stderr: "usage: bad\n" });
  const held = defaultRunner(
    ["severity"],
    {
      ...fxMap.env,
      REPLY:
        '{"jsonrpc":"2.0","id":1,"result":{"status":3,"stdout":"action: hold\\n","stderr":"note\\n"}}',
    },
    2000,
  );
  assert.deepEqual(held, { exitCode: 3, stdout: "action: hold\n", stderr: "note\n" });
  assert.equal(fxMap.pySpawns(), "");
  assert.equal(fxMap.workerSpawns(), 2);
});
