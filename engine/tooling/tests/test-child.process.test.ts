import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { closeAndWait, guardChildStdin, safeEndStdin, waitForClose } from "../test-child.ts";

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

void test(
  "waitForClose resolves immediately when child already exited with code 0 or non-zero",
  {
    timeout: PROCESS_HANG_TIMEOUT_MS,
  },
  async () => {
    for (const expected of [0, 7]) {
      const child = spawn(process.execPath, ["-e", `process.exit(${expected})`], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      while (child.exitCode === null && child.signalCode === null) {
        await sleep(10);
      }
      const result = await waitForClose(child);
      assert.deepEqual(result, { code: expected, signal: null });
    }
  },
);

void test(
  "waitForClose resolves immediately when child was already killed by signal",
  {
    timeout: PROCESS_HANG_TIMEOUT_MS,
  },
  async () => {
    for (const sig of ["SIGTERM", "SIGKILL"] as const) {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.kill(sig);
      while (child.exitCode === null && child.signalCode === null) {
        await sleep(10);
      }
      const result = await waitForClose(child);
      assert.deepEqual(result, { code: null, signal: sig });
    }
  },
);

void test("waitForClose resolves with exact code and signal when child exits after listener attaches", async () => {
  const exiting = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(5), 40)"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exitResult = await waitForClose(exiting);
  assert.deepEqual(exitResult, { code: 5, signal: null });

  const signaled = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pending = waitForClose(signaled);
  signaled.kill("SIGTERM");
  const sigResult = await pending;
  assert.deepEqual(sigResult, { code: null, signal: "SIGTERM" });
});

void test(
  "waitForClose and closeAndWait do not hang after stdout.once('data') leaves stdout paused",
  {
    timeout: PROCESS_HANG_TIMEOUT_MS,
  },
  async () => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        [
          `process.stdout.write("ready\\n");`,
          `process.stdin.resume();`,
          `process.stdin.on("end", () => {`,
          `  process.stdout.write("trailing\\n");`,
          `  process.exit(0);`,
          `});`,
        ].join("\n"),
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.once("data", () => resolve());
    });
    const res = await closeAndWait(child);
    assert.deepEqual(res, { code: 0, signal: null });

    const selfExit = spawn(
      process.execPath,
      ["-e", `process.stdout.write("ready\\n"); setTimeout(() => process.exit(3), 20);`],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await new Promise<void>((resolve, reject) => {
      selfExit.once("error", reject);
      selfExit.stdout.once("data", () => resolve());
    });
    while (selfExit.exitCode === null && selfExit.signalCode === null) {
      await sleep(10);
    }
    assert.deepEqual(await waitForClose(selfExit), { code: 3, signal: null });
  },
);

void test("safeEndStdin and closeAndWait suppress EPIPE/closed-pipe errors when child exits early", async () => {
  const child1 = spawn(process.execPath, ["-e", "process.exit(4)"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  guardChildStdin(child1);
  guardChildStdin(child1);
  assert.equal(child1.stdin.listenerCount("error"), 1);

  while (child1.exitCode === null && child1.signalCode === null) {
    await sleep(10);
  }
  safeEndStdin(child1, "payload\n");
  assert.deepEqual(await waitForClose(child1), { code: 4, signal: null });

  const child2 = spawn(process.execPath, ["-e", "process.exit(9)"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  while (child2.exitCode === null && child2.signalCode === null) {
    await sleep(10);
  }
  const res2 = await closeAndWait(child2, "payload\n");
  assert.deepEqual(res2, { code: 9, signal: null });
});

void test(
  "closeAndWait suppresses real EPIPE when live child closes stdin before write",
  {
    timeout: PROCESS_HANG_TIMEOUT_MS,
  },
  async () => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `import { closeSync } from "node:fs";`,
          `closeSync(0);`,
          `process.stdout.write("r");`,
          `setTimeout(() => process.exit(0), 200);`,
        ].join("\n"),
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`child exited before ready: ${String(code)}`)));
      child.stdout.once("data", () => resolve());
    });
    const res = await closeAndWait(child, "x".repeat(1 << 20));
    assert.deepEqual(res, { code: 0, signal: null });
  },
);

void test("waitForClose rejects cleanly on spawn error (ENOENT)", async () => {
  const missing = join(import.meta.dirname, "definitely-nonexistent-binary-ft3a-test");
  const child = spawn(missing, [], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  await assert.rejects(
    waitForClose(child),
    (err: unknown) => err instanceof Error && "code" in err && err.code === "ENOENT",
  );
});
