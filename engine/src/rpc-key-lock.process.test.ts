import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readlinkSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  parse,
  fingerprint,
  bridge,
  diagnostic,
  effects,
  env,
  frame,
  hold,
  lock,
  log,
  nodeArgs,
  options,
  pythonArgs,
  read,
  receipt,
  result,
  root,
  run,
} from "../tooling/tests/rpc-key-fixture.ts";

function worker(python: boolean, args: string[], extra = {}) {
  const child = spawn(python ? "python3" : process.execPath, args, {
    ...options,
    env: { ...env, ...extra },
  });
  const pid = child.pid;
  assert.notEqual(pid, undefined);
  const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  let out = "",
    err = "";
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    err += chunk.toString();
  });
  async function until(marker: string) {
    while (!out.includes(marker)) {
      assert.equal(child.stdout.readableEnded, false, out + err);
      await Promise.race([once(child.stdout, "data"), closed]);
      if (child.exitCode !== null || child.signalCode !== null) assert.fail(out + err);
    }
  }
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      assert.equal(child.pid, pid);
      child.kill("SIGKILL");
    }
    return closed;
  }
  async function waitingForLock() {
    // On Linux require both workers to open the actual inode before releasing the parent lock.
    if (process.platform !== "linux") return;
    const dir = "/proc/" + pid + "/fd";
    while (child.exitCode === null && child.signalCode === null && existsSync(dir)) {
      try {
        for (const fd of readdirSync(dir)) {
          if (readlinkSync(dir + "/" + fd) === lock()) return;
        }
      } catch (error) {
        // A worker can exit between listing and reading a descriptor.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "EACCES") throw error;
      }
      await delay(10);
    }
    assert.fail("exited before opening the shared lock: " + out + err);
  }
  return { child, closed, until, stop, waitingForLock, output: () => out, errors: () => err };
}
void test("warm workers race for a fresh key behind the same exclusive lock", async () => {
  mkdirSync(root, { mode: 0o700 });
  const release = hold(lock());
  const pair = [worker(true, pythonArgs), worker(false, nodeArgs())];
  try {
    try {
      await Promise.all(
        pair.map(async (w) => {
          w.child.stdin.write(frame(null));
          await w.until("\n");
        }),
      );
      for (const w of pair) w.child.stdin.end(frame(log()));
      await Promise.all(pair.map((w) => w.waitingForLock()));
      assert.equal(existsSync(receipt()), false);
      assert.equal(effects(), 0);
    } finally {
      release();
    }
    const replies = await Promise.all(
      pair.map(async (w) => {
        assert.deepEqual(await w.closed, [0, null], w.errors());
        assert.equal(w.errors(), "");
        return w.output().split("\n").slice(1).join("\n");
      }),
    );
    const [a, b] = replies;
    assert.ok(a !== undefined);
    result(a);
    assert.equal(b, a);
    assert.equal(effects(), 1);
    assert.deepEqual(parse(read(receipt())).result, result(a));
  } finally {
    await Promise.all(pair.map((w) => w.stop()));
  }
});

// Resolve pdb stops from the oracle source so imports and unrelated edits can move.
function debuggerArgs(after: boolean) {
  const source = fileURLToPath(
    new URL("../../skills/agent-orchestration/scripts/orch_idempotency.py", import.meta.url),
  );
  const lines = read(source).split("\n");
  const line = after
    ? lines.findLastIndex((s) => s.includes("core._atomic_text(path,"))
    : lines.findIndex((s) => s.trim() === "if group:");
  assert.ok(line > 0);
  return [
    "-IB",
    "-m",
    "pdb",
    "-c",
    "break " + source + ":" + (line + 1),
    "-c",
    "continue",
    bridge,
    "--cli",
    "log",
    ...log().params.argv,
  ];
}
function probe() {
  return spawnSync("/usr/bin/flock", ["-xn", lock(), "/bin/true"], options).status;
}
for (const python of [true, false]) {
  for (const phase of ["before", "after"]) {
    void test(
      "SIGKILL " + (python ? "Python" : "Node") + " " + phase + " effect releases the pending key",
      async () => {
        const w = worker(python, python ? debuggerArgs(phase === "after") : nodeArgs(true), {
          TEST_RECEIPT: receipt(),
          TEST_PHASE: phase,
        });
        const count = phase === "after" ? 1 : 0;
        try {
          if (!python) w.child.stdin.write(frame(log()));
          await w.until(python ? "(Pdb) " : "\n");
          if (!python) assert.equal(w.output(), "paused\n");
          const pending = parse(read(receipt()));
          assert.ok(!Object.hasOwn(pending, "result"));
          fingerprint(pending.fingerprint);
          assert.equal(effects(), count);
          assert.equal(probe(), 1);
        } finally {
          const exit = await w.stop();
          if (existsSync(receipt())) assert.deepEqual(exit, [null, "SIGKILL"]);
        }
        assert.equal(probe(), 0);
        const bytes = read(receipt());
        diagnostic("inspect the interrupted mutation");
        const oracle = run(true, frame(log()));
        assert.equal(parse(oracle).error?.code, -32000);
        const retry = run(!python, frame(log()));
        assert.equal(parse(retry).error?.code, -32000, retry);
        assert.equal(retry, oracle);
        assert.equal(read(receipt()), bytes);
        assert.equal(effects(), count);
      },
    );
  }
}
