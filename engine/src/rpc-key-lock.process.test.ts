import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  assets,
  cwd,
  flags,
  home,
  request,
  ledger,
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
  state,
  root,
  run,
} from "../tooling/tests/rpc-key-fixture.ts";
import { tree } from "./slice-router/host-shape/tree.ts";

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
const plan = join(state, "plans", "harvest.md");
const edit = request("item", ["harvest", "item-7", "--state", "in progress", "--note", "picked"]);
function prepare(call: typeof edit) {
  if (call === edit) unlinkSync(plan + ".dispatch.json");
  return () => (call === edit ? Number(read(plan).includes("picked")) : effects());
}
for (const call of [log(), edit])
  void test(
    call.params.command + " warm workers race for a fresh key behind the same exclusive lock",
    async () => {
      const count = prepare(call);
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
          for (const w of pair) w.child.stdin.end(frame(call));
          await Promise.all(pair.map((w) => w.waitingForLock()));
          assert.equal(existsSync(receipt()), false);
          assert.equal(count(), 0);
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
        assert.equal(count(), 1);
        assert.deepEqual(parse(read(receipt())).result, result(a));
      } finally {
        await Promise.all(pair.map((w) => w.stop()));
      }
    },
  );

// Resolve pdb stops from the oracle source so imports and unrelated edits can move.
function debuggerArgs(after: boolean, call: typeof edit) {
  const source = join(
    import.meta.dirname,
    "../../skills/agent-orchestration/scripts/orch_idempotency.py",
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
    call.params.command,
    ...call.params.argv,
  ];
}
function probe() {
  return spawnSync("/usr/bin/flock", ["-xn", lock(), "/bin/true"], options).status;
}
for (const call of [log(), edit])
  for (const python of [true, false]) {
    for (const phase of ["before", "after"]) {
      void test(
        call.params.command +
          " SIGKILL " +
          (python ? "Python" : "Node") +
          " " +
          phase +
          " effect releases the pending key",
        async () => {
          const observed = prepare(call);
          const w = worker(
            python,
            python ? debuggerArgs(phase === "after", call) : nodeArgs(true),
            {
              TEST_RECEIPT: receipt(),
              TEST_PHASE: phase,
            },
          );
          const count = phase === "after" ? 1 : 0;
          try {
            if (!python) w.child.stdin.write(frame(call));
            await w.until(python ? "(Pdb) " : "\n");
            if (!python) assert.equal(w.output(), "paused\n");
            const pending = parse(read(receipt()));
            assert.ok(!Object.hasOwn(pending, "result"));
            fingerprint(pending.fingerprint);
            assert.equal(observed(), count);
            assert.equal(probe(), 1);
          } finally {
            const exit = await w.stop();
            if (existsSync(receipt())) assert.deepEqual(exit, [null, "SIGKILL"]);
          }
          assert.equal(probe(), 0);
          const bytes = read(receipt());
          if (call !== edit) diagnostic("inspect the interrupted mutation");
          const oracle = run(true, frame(call));
          assert.equal(parse(oracle).error?.code, -32000);
          const retry = run(!python, frame(call));
          assert.equal(parse(retry).error?.code, -32000, retry);
          assert.equal(retry, oracle);
          assert.equal(read(receipt()), bytes);
          assert.equal(observed(), count);
        },
      );
    }
  }

const deferred = '{"status":"defer"}\n';

function hostDecline(kind: string) {
  if (kind === "link") {
    symlinkSync(assets, join(cwd, "link.yaml"));
    return { command: "log", argv: [...flags, "--assets", "link.yaml"] };
  }
  if (kind === "url")
    return {
      command: "log",
      argv: flags.map((v) => (v === "one line" ? "https://example.invalid/test" : v)),
    };
  unlinkSync(plan + ".dispatch.json");
  const argv = ["harvest", "item-7", "--state", "in progress"];
  if (kind === "board" || kind === "alias") {
    writeFileSync(
      assets,
      read(assets).replace("  board:\n", "  board:\n    thread_id_max_chars: 300\n"),
    );
    if (kind === "alias") {
      const alias = join(state, "alias.yaml");
      symlinkSync(assets, alias);
      argv.push("--assets", alias);
    }
  }
  return { command: "item", argv };
}

for (const pythonFirst of [false, true]) {
  void test(
    "caller timezone allows same-key item replay, Python first=" + String(pythonFirst),
    () => {
      replaysAcrossSides("timezone", pythonFirst);
      assert.ok(
        read(plan)
          .split("\n")
          .find((row) => row.startsWith("| item-7 |"))
          ?.includes("in progress") === true,
      );
    },
  );
  void test("linked assets log once across sides, Python first=" + String(pythonFirst), () => {
    replaysAcrossSides("link", pythonFirst);
    assert.equal(read(join(cwd, "ledger.jsonl")).trim().split("\n").length, 1);
  });
}

function replaysAcrossSides(kind: "link" | "timezone", pythonFirst: boolean): void {
  const params = hostDecline(kind);
  const caller = kind === "timezone" ? { TZ: "Pacific/Auckland" } : {};
  const input = frame(request(params.command, params.argv), cwd, caller);
  const first = run(pythonFirst, input);
  result(first);
  const saved = tree(home);
  assert.deepEqual(result(run(!pythonFirst, input)), result(first));
  assert.deepEqual(tree(home), saved);
}

for (const kind of ["board", "alias", "url"]) {
  for (const pythonFirst of [false, true]) {
    void test(
      "host decline " + kind + " preserves same-key fallback, Python first=" + String(pythonFirst),
      () => {
        const params = hostDecline(kind);
        const call = request(params.command, params.argv);
        const input = frame(call, cwd);
        const initial = tree(home);
        assert.equal(run(false, frame({ ...call, params }, cwd)), deferred);
        assert.deepEqual(tree(home), initial);

        const original = pythonFirst ? run(true, input) : undefined;
        if (original !== undefined) result(original);
        mkdirSync(root, { recursive: true, mode: 0o700 });
        const before = tree(home);
        const actual = run(false, input);
        const after = tree(home);
        // The engine declines an alias before the store. The others it declines while holding the
        // key, after it cleaned the store as Python does.
        const left = [lock(), join(root, ".sweep"), join(root, ".sweep.lock")];
        if (!pythonFirst && kind !== "alias")
          for (const path of left) {
            assert.ok(existsSync(path), path);
            delete after[path.slice(home.length + 1)];
          }
        const pending = existsSync(receipt()) && !Object.hasOwn(parse(read(receipt())), "result");
        const fallback = run(true, input);
        assert.equal(
          pending,
          false,
          "reserved a deferred mutation: " + actual + "Python retry: " + fallback,
        );
        if (actual !== deferred) assert.equal(actual, original);
        assert.deepEqual(after, before);
        result(fallback);
        if (original !== undefined) assert.equal(fallback, original);
        assert.deepEqual(parse(read(receipt())).result, result(fallback));
        assert.equal(effects(), kind === "url" ? 1 : 0);
        if (params.command === "item")
          assert.ok(
            read(plan)
              .split("\n")
              .find((row) => row.startsWith("| item-7 |"))
              ?.includes("in progress") === true,
          );
        const final = tree(home);
        assert.equal(run(true, input), fallback);
        assert.deepEqual(tree(home), final);
      },
    );
  }
}

void test("SIGKILL before the marker releases the key for exactly one Python write", async () => {
  const w = worker(false, nodeArgs(true), { TEST_RECEIPT: receipt(), TEST_LEDGER: ledger });
  try {
    w.child.stdin.write(frame(log()));
    await w.until("paused\n");
    assert.equal(probe(), 1);
    assert.equal(existsSync(receipt()), false);
    assert.equal(effects(), 0);
  } finally {
    assert.deepEqual(await w.stop(), [null, "SIGKILL"]);
  }
  assert.equal(probe(), 0);
  const first = run(true, frame(log()));
  result(first);
  assert.equal(run(false, frame(log())), first);
  assert.equal(effects(), 1);
});

void test("a deferred ledger create after the marker returns a terminal RPC error", async () => {
  unlinkSync(ledger);
  const w = worker(false, nodeArgs(true), {
    TEST_RECEIPT: receipt(),
    TEST_LEDGER: ledger,
    TEST_PHASE: "create",
  });
  try {
    w.child.stdin.end(frame(log()));
    assert.deepEqual(await w.closed, [0, null], w.errors());
    assert.equal(parse(w.output()).error?.code, -32603);
  } finally {
    await w.stop();
  }
  assert.equal(probe(), 0);
  const bytes = read(receipt());
  assert.equal(parse(bytes).result, undefined);
  assert.equal(parse(run(true, frame(log()))).error?.code, -32000);
  assert.equal(read(receipt()), bytes);
  assert.equal(existsSync(ledger), false);
});
