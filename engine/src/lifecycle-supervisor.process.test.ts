// Process tests: the supervisor owns a real POSIX process group, so these spawn real shells.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";
import { exitStatus, superviseCommand } from "./lifecycle-supervisor.ts";

const cliPath = join(import.meta.dirname, "lifecycle-hook-cli.ts");
const testTimeout = { timeout: PROCESS_HANG_TIMEOUT_MS };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function gone(pid: number, ms = 5000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (alive(pid)) {
    if (Date.now() >= deadline) return false;
    await delay(20);
  }
  return true;
}

async function firstLine(stream: Readable | null): Promise<number> {
  assert.ok(stream);
  let text = "";
  for await (const chunk of stream) {
    text += String(chunk);
    if (text.includes("\n")) break;
  }
  const pid = Number(text.trim().split("\n")[0]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0, `expected a pid, got ${JSON.stringify(text)}`);
  return pid;
}

void test(
  "child exit status propagates and the leader is reaped (no zombie)",
  testTimeout,
  async () => {
    const supervised = superviseCommand("sh", ["-c", "exit 7"], { stdio: "ignore" });
    const result = await supervised.done;
    assert.equal(result.code, 7);
    assert.equal(result.cancelled, false);
    assert.equal(exitStatus(result), 7);
    assert.ok(supervised.pid !== null);
    assert.equal(alive(supervised.pid), false);
  },
);

void test("cancellation kills a grandchild that ignores SIGTERM", testTimeout, async () => {
  const script = 'trap "" TERM; sleep 30 & echo $!; wait';
  const supervised = superviseCommand("sh", ["-c", script], {
    stdio: ["ignore", "pipe", "ignore"],
    graceMs: 200,
  });
  const grandchild = await firstLine(supervised.child.stdout);
  assert.equal(alive(grandchild), true);
  supervised.cancel("SIGTERM");
  const result = await supervised.done;
  assert.equal(result.cancelled, true);
  assert.equal(result.signal, "SIGKILL");
  assert.equal(exitStatus(result), 137);
  assert.equal(await gone(grandchild), true);
});

void test(
  "members left behind by a leader that exits normally are terminated",
  testTimeout,
  async () => {
    const supervised = superviseCommand("sh", ["-c", "sleep 30 & echo $!; exit 0"], {
      stdio: ["ignore", "pipe", "ignore"],
      graceMs: 200,
    });
    const grandchild = await firstLine(supervised.child.stdout);
    const result = await supervised.done;
    assert.equal(result.code, 0);
    assert.equal(result.cancelled, false);
    assert.equal(await gone(grandchild), true);
  },
);

void test("a command that cannot start reports 127", testTimeout, async () => {
  const result = await superviseCommand("ao-no-such-command-for-test", [], { stdio: "ignore" })
    .done;
  assert.equal(result.pid, null);
  assert.ok(result.error !== null);
  assert.equal(exitStatus(result), 127);
});

void test(
  "supervise CLI forwards SIGTERM, leaves no grandchild, and exits 143",
  testTimeout,
  async () => {
    const cli = spawn(
      process.execPath,
      [cliPath, "supervise", "--grace-ms", "300", "--", "sh", "-c", "sleep 30 & echo $!; wait"],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const grandchild = await firstLine(cli.stdout);
    assert.equal(alive(grandchild), true);
    const exited = once(cli, "exit");
    cli.kill("SIGTERM");
    const [code] = (await exited) as [number | null];
    assert.equal(code, 143);
    assert.equal(await gone(grandchild), true);
  },
);

void test(
  "supervise CLI escalates to SIGKILL after AO_SUPERVISOR_GRACE_MS when SIGTERM is ignored",
  testTimeout,
  async () => {
    const script = 'trap "" TERM; sleep 30 & echo $!; wait';
    const cli = spawn(process.execPath, [cliPath, "supervise", "--", "sh", "-c", script], {
      stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, AO_SUPERVISOR_GRACE_MS: "200" },
    });
    const grandchild = await firstLine(cli.stdout);
    const exited = once(cli, "exit");
    cli.kill("SIGTERM");
    const [code] = (await exited) as [number | null];
    assert.equal(code, 137);
    assert.equal(await gone(grandchild), true);
  },
);

void test(
  "F1: a worker that outlives its cancelled leader keeps the grace period",
  testTimeout,
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ao-supervisor-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const flushed = join(dir, "flushed");
    const worker = join(dir, "worker.sh");
    writeFileSync(
      worker,
      `trap 'sleep 0.3; echo flushed > "${flushed}"; exit 0' TERM\necho ready\nwhile :; do sleep 0.05; done\n`,
    );
    const supervised = superviseCommand("sh", ["-c", `sh "${worker}" & wait`], {
      stdio: ["ignore", "pipe", "ignore"],
      graceMs: 3000,
    });
    for await (const chunk of supervised.child.stdout ?? [])
      if (String(chunk).includes("ready")) break;
    supervised.cancel("SIGTERM");
    const result = await supervised.done;
    assert.equal(result.cancelled, true);
    assert.equal(readFileSync(flushed, "utf8"), "flushed\n");
  },
);

// The child signals the CLI the instant it starts, while it ignores SIGTERM and exits 7: a CLI
// whose handlers were not yet installed dies of the default action (exit by signal, code null).
void test(
  "supervise CLI forwards a signal that arrives as soon as the child starts",
  testTimeout,
  () => {
    const script = 'trap "" TERM; kill -TERM $PPID; sleep 0.05; exit 7';
    for (let run = 0; run < 10; run += 1) {
      const cli = spawnSync(process.execPath, [cliPath, "supervise", "--", "sh", "-c", script], {
        encoding: "utf8",
      });
      assert.deepEqual([cli.status, cli.signal], [7, null], `run ${run}`);
    }
  },
);

void test("F4: supervise rejects --grace-ms without a value", testTimeout, () => {
  const run = spawnSync(
    process.execPath,
    [cliPath, "supervise", "--grace-ms", "--", "sh", "-c", "exit 3"],
    {
      encoding: "utf8",
    },
  );
  assert.equal(run.status, 2);
  assert.ok(run.stderr.startsWith("usage: supervise"));
});
