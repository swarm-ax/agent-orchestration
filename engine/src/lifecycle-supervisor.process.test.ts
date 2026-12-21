// Process tests: the supervisor owns a real POSIX process group, so these spawn real shells.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import type { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { exitStatus, superviseCommand } from "./lifecycle-supervisor.ts";

const cliPath = join(import.meta.dirname, "lifecycle-hook-cli.ts");
const testTimeout = { timeout: 20_000 };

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
  const grandchild = await firstLine(supervised.stdout);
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
    const grandchild = await firstLine(supervised.stdout);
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
