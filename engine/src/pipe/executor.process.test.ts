import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { executePipe } from "./executor.ts";

void test("defaultRunner enforces spawnSync timeout on a locked receipt and skips downstream steps", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orch-pipe-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const assets = join(dir, "assets.yaml");
  writeFileSync(assets, "providers: {}\n");
  const idDir = join(dir, ".idempotency");
  mkdirSync(idDir, { recursive: true });
  const key = "pipe-timeout-key:step1";
  const prefix = createHash("sha256").update(key, "ascii").digest("hex").slice(0, 3);
  const lockPath = join(idDir, `lock-${prefix}`);
  writeFileSync(lockPath, "");
  const locker = spawn(
    "python3",
    [
      "-c",
      "import fcntl, sys, time; f=open(sys.argv[1],'r+'); fcntl.flock(f, fcntl.LOCK_EX); print('locked', flush=True); time.sleep(5)",
      lockPath,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  t.after(() => locker.kill("SIGKILL"));
  await new Promise<void>((resolve, reject) => {
    locker.stdout.once("data", () => resolve());
    locker.once("exit", () => reject(new Error("locker exited before locking")));
  });

  const result = executePipe(
    {
      steps: [
        { id: "step1", operation: "status", args: { argv: ["x", "ok"], assets } },
        { id: "step2", operation: "check", after: ["step1"] },
      ],
    },
    { idempotencyKey: "pipe-timeout-key", timeoutMs: 250, env: process.env }, // timeout-contract: exercise command expiration
  );
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 124);
  assert.equal(result.haltedAt, "step1");
  assert.equal(result.action?.includes("timed out"), true);
  assert.deepEqual(
    result.steps.map((s) => [s.id, s.status]),
    [
      ["step1", "failed"],
      ["step2", "skipped"],
    ],
  );
});

void test("defaultRunner invokes real bridge.py --cli cleanly", () => {
  const result = executePipe(
    { steps: [{ id: "help", operation: "check", args: { help: true } }] },
    { env: process.env, timeoutMs: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.steps[0]?.status, "completed");
});
