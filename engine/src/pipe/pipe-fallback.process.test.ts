import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fileFlock } from "../idempotency-store.ts";
import { runKeyed } from "../slice-router/keyed-cli.ts";
import { executePipe } from "./executor.ts";
import { cliEntry, pipeFixture } from "./pipe-parity-fixture.fixture.ts";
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

  // python still rolls back to Python when AO_ALLOW_PYTHON is unset.
  fx.resetTraces();
  const rollback = executePipe(
    { steps: [{ id: "s", operation: "severity" }] },
    { env: { ...fx.env, AO_ALLOW_PYTHON: undefined, AO_ENGINE: "python" } },
  );
  assert.equal(rollback.exitCode, 99);
  assert.ok(fx.pySpawns().includes("--cli severity"));
});

void test("F2: hybrid runs ported steps in TS with AO_ALLOW_PYTHON unset or 0 and falls back only on defer", (t) => {
  const fx = pipeFixture(t);
  for (const allow of [undefined, "0"] as const) {
    fx.resetTraces();
    const res = executePipe(
      { steps: [{ id: "s", operation: "severity" }] },
      { env: { ...fx.env, AO_ENGINE: "hybrid", AO_ALLOW_PYTHON: allow } },
    );
    assert.equal(res.exitCode, 0, String(allow));
    assert.equal(res.steps[0]?.status, "completed");
    assert.ok(res.steps[0].stdout.includes("P0:"));
    assert.equal(fx.workerSpawns(), 1);
    assert.equal(fx.pySpawns(), "");
  }

  // With hybrid and a deferring step: unset falls back to Python, 0 blocks cleanly.
  fx.resetTraces();
  const deferred = executePipe(
    { steps: [{ id: "h", operation: "history", args: { json: true } }] },
    { env: { ...fx.env, AO_ENGINE: "hybrid", AO_ALLOW_PYTHON: undefined } },
  );
  assert.equal(deferred.exitCode, 99);
  assert.ok(fx.pySpawns().includes("--cli history --json"));
  assert.equal(fx.workerSpawns(), 1);

  fx.resetTraces();
  const blocked = executePipe(
    { steps: [{ id: "h", operation: "history", args: { json: true } }] },
    { env: { ...fx.env, AO_ENGINE: "hybrid", AO_ALLOW_PYTHON: "0" } },
  );
  assert.equal(blocked.exitCode, 1);
  assert.equal(blocked.steps[0]?.status, "failed");
  assert.ok(blocked.steps[0].stderr.startsWith("error: step deferred to Python\n"));
  assert.ok(blocked.steps[0].stderr.includes("\naction: AO_ALLOW_PYTHON=0 "));
  assert.equal(fx.pySpawns(), "");
  assert.equal(fx.workerSpawns(), 1);
});

void test("F4: absent --state-db is not created when a step is refused", (t) => {
  const fx = pipeFixture(t);
  const dbPath = join(fx.home, "absent.sqlite");
  const inputPath = join(fx.home, "batch.jsonl");
  writeFileSync(inputPath, JSON.stringify({ id: "s", operation: "severity" }) + "\n");
  const res = spawnSync(
    process.execPath,
    [cliEntry, "pipe", "batch", "--file", inputPath, "--state-db", dbPath],
    {
      cwd: fx.home,
      env: { ...fx.env, AO_ENGINE: "python" },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.ifError(res.error);
  assert.equal(res.status, 1);
  assert.equal(existsSync(dbPath), false);
  assert.equal(fx.pySpawns(), "");
  assert.equal(fx.workerSpawns(), 0);

  // Also when a key is supplied and the step is refused.
  const keyedDb = join(fx.home, "absent-keyed.sqlite");
  const keyed = executePipe(
    { steps: [{ id: "s", operation: "severity" }] },
    { env: { ...fx.env, AO_ENGINE: "python" }, stateDbPath: keyedDb, idempotencyKey: "k" },
  );
  assert.equal(keyed.exitCode, 1);
  assert.equal(existsSync(keyedDb), false);
  assert.equal(fx.pySpawns(), "");

  // R2-F2: existing 0-byte --state-db stays 0 bytes when a keyed step is refused.
  const emptyDb = join(fx.home, "empty.sqlite");
  writeFileSync(emptyDb, "");
  const emptyRefused = executePipe(
    { steps: [{ id: "s", operation: "severity" }] },
    { env: { ...fx.env, AO_ENGINE: "python" }, stateDbPath: emptyDb, idempotencyKey: "k" },
  );
  assert.equal(emptyRefused.exitCode, 1);
  assert.equal(statSync(emptyDb).size, 0);

  // R2-F2: invalid --state-db (sidecar name or missing parent) fails before mutating log step runs.
  const fxMut = pipeFixture(t, { assetsYaml: "providers: {}\n" });
  const mutInput = join(fxMut.home, "mut.jsonl");
  writeFileSync(
    mutInput,
    JSON.stringify({
      id: "save",
      operation: "log",
      args: { event: "friction", repo: "orchard", ref: "demo", note: "first" },
    }) + "\n",
  );
  const tree = () =>
    readdirSync(fxMut.home, { recursive: true })
      .map((entry) => String(entry))
      .filter(
        (entry) =>
          !entry.startsWith("bin") && entry !== "python-spawns" && entry !== "worker-spawns",
      )
      .sort();
  const beforeTree = tree();
  for (const [badDb, expectedErr] of [
    [join(fxMut.home, "receipt-wal"), "sidecar"],
    [join(fxMut.home, "no-such-dir", "state.db"), "unable to open database file"],
  ] as const) {
    const invalid = spawnSync(
      process.execPath,
      [
        cliEntry,
        "pipe",
        "batch",
        "--file",
        mutInput,
        "--idempotency-key",
        "ex",
        "--state-db",
        badDb,
      ],
      { cwd: fxMut.home, env: fxMut.env, encoding: "utf8", timeout: 15_000 },
    );
    assert.ifError(invalid.error);
    assert.equal(invalid.status, 2, badDb);
    assert.ok(invalid.stderr.includes(expectedErr), invalid.stderr);
    assert.deepEqual(tree(), beforeTree, badDb);
    assert.equal(fxMut.workerSpawns(), 0, badDb);
    assert.equal(fxMut.pySpawns(), "", badDb);
  }
});

void test("R2-F3: a keyed forge gate runs its own probe once and names its defer, where Python may not run", (t) => {
  const handler = { status: "defer", reason: "fixture handler" } as const;
  for (const [argv, allowPython] of [
    [["--status", "--ref", "item-1", "--risk", "low"], false],
    [["--operation", "merge", "--ref", "item-1", "--risk", "low"], false],
    [["--operation", "merge", "--ref", "item-1", "--risk", "low"], true],
  ] as const) {
    const fx = pipeFixture(t);
    let calls = 0;
    const ctx = {
      cwd: fx.home,
      route: {
        env: {
          HOME: fx.home,
          AO_ENGINE: "ts",
          AGENT_ORCHESTRATION_ASSETS: join(fx.home, "assets.yaml"),
        },
        assets: { preferences: { runtime: { engine: "ts" } } },
        allowPython,
        nativeAvailable: false,
        nodeAvailable: true,
      },
    };
    const out = runKeyed(
      "land-check",
      [...argv, "--idempotency-key", "sample"],
      () => {
        calls++;
        return handler;
      },
      ctx,
      fileFlock,
    );
    assert.deepEqual(out, allowPython ? undefined : handler, JSON.stringify(argv));
    assert.equal(calls, 1, JSON.stringify(argv));
    assert.equal(existsSync(join(fx.home, ".idempotency")), false, JSON.stringify(argv));
  }
});

void test("F7/R2-F4: model views refusal uses pipe stderr contract while lookalikes pass through untouched", (t) => {
  const fx = pipeFixture(t, { assetsYaml: "providers: {}\n" });
  const prevCwd = process.cwd();
  process.chdir(fx.home);
  t.after(() => process.chdir(prevCwd));
  const res = executePipe(
    {
      steps: [
        {
          id: "m",
          operation: "history",
          args: { argv: ["--models", "--json", "--now", "2026-12-30T10:00:00Z"] },
        },
      ],
    },
    { env: fx.env },
  );
  assert.equal(res.exitCode, 1);
  const step = res.steps[0];
  assert.equal(step?.status, "failed");
  assert.equal(step.stdout, "");
  assert.ok(step.stderr.startsWith("error: model views unavailable without Python ("));
  assert.ok(
    step.stderr.includes(
      "\naction: unset AO_ALLOW_PYTHON (or set AO_ALLOW_PYTHON=1) and rerun orch.py history --models\n",
    ),
  );
  assert.equal(fx.pySpawns(), "");
  assert.equal(fx.workerSpawns(), 1);

  // R2-F4: foreign action line, extra trailing line, and prefixed stdout pass through untouched.
  const hook = `import { appendFileSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      appendFileSync(process.env.WORKER_TRACE, "1");
      process.stdout.write(process.env.REPLY + "\\n");
      process.exit(0);
    }`;
  const fxLook = pipeFixture(t, { replyHook: hook });
  for (const stdout of [
    "model views unavailable without Python (x)\naction: run something else\n",
    "model views unavailable without Python (x)\naction: unset AO_ALLOW_PYTHON (or set AO_ALLOW_PYTHON=1) and rerun orch.py history --models\nextra\n",
    "note: prefix\nmodel views unavailable without Python (x)\naction: unset AO_ALLOW_PYTHON (or set AO_ALLOW_PYTHON=1) and rerun orch.py history --models\n",
  ]) {
    const reply = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { status: 1, stdout, stderr: "" },
    });
    const out = defaultRunner(["severity"], { ...fxLook.env, REPLY: reply }, 2000);
    assert.deepEqual(out, { exitCode: 1, stdout, stderr: "" }, stdout);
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
/bin/sleep 1.35
echo done > "$DONE_TRACE"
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

  // F6: budget 2000ms, worker consumes 1000ms, fallback sleeps 1350ms before writing DONE_TRACE.
  // Passing remaining time (~1000ms) ends with 124 without completing the fallback effect;
  // passing the full 2000ms budget would finish at ~2.35s with exit 0 and DONE_TRACE created.
  const slowHook = `import { appendFileSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      appendFileSync(process.env.WORKER_TRACE, "1");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      process.stdout.write('{"status":"defer"}\\n');
      process.exit(0);
    }`;
  const fxSlow = pipeFixture(t, { replyHook: slowHook, pythonScript: pySlow });
  const pyTraceSlow = join(fxSlow.home, "python-spawns");
  const doneTrace = join(fxSlow.home, "fallback-done");
  const envSlow = {
    ...fxSlow.env,
    AO_ALLOW_PYTHON: undefined,
    PY_TRACE: pyTraceSlow,
    DONE_TRACE: doneTrace,
  };
  const timedOut = defaultRunner(["severity"], envSlow, 2000);
  assert.equal(timedOut.exitCode, 124);
  assert.ok(timedOut.stderr.includes("timed out"));
  assert.equal(existsSync(doneTrace), false);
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
