import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { getPriority } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { scratchRoot } from "../scratch-root.ts";

const repository = resolve(import.meta.dirname, "../../..");
const cli = resolve(import.meta.dirname, "../local-priority.ts");

// Each worker prints "busy" the first time every slot is taken, "held" once it owns one,
// and lets go when its input closes. "orphan" also leaves a child that inherits the slot file.
// A kind as the mode asks for that second slot after the first input line.
const workers = {
  node: `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { existsSync, readdirSync, readFileSync, readlinkSync, readSync, writeSync } from "node:fs";
    import { acquireVerifySlot } from ${JSON.stringify(cli)};
    if (process.env.TEST_QUEUE_FULL === "1") {
      const mkdir = fs.mkdirSync;
      fs.mkdirSync = (path, options) => {
        if (String(path).includes("/.queue-verify")) {
          throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        }
        return mkdir(path, options);
      };
      syncBuiltinESMExports();
    }
    let said = false;
    let reported = false;
    const host = { readHostFile: (path) => path === "/proc/meminfo"
      ? "MemAvailable: " + process.env.TEST_HOST_MEM_KIB + " kB" : "0.01 0 0",
      now: () => said ? 5000 : 0,
      memory: () => ({ share: process.env.TEST_MEMORY_READY && !existsSync(process.env.TEST_MEMORY_READY) ? 1 : 0, full: 0 }),
      headroom: () => Infinity, sleep: (ms) => {
      if (said && !reported && process.env.TEST_FULL_STDERR === "1") {
        writeSync(1, "noticed\\n");
        reported = true;
      }
      if (!said) writeSync(1, "busy\\n");
      said = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(Number(process.env.TEST_POLL_MS ?? 20), process.env.TEST_REAL_POLL === "1" || ms >= 350 ? ms : 0));
    } };
    const [, kind, mode] = process.argv;
    const slot = acquireVerifySlot(kind, host);
    if (mode === "orphan") {
      const table = "/proc/self/fd";
      const files = !existsSync(table) ? [] : readdirSync(table).map(Number).filter((fd) => {
        try { return readlinkSync(table + "/" + fd).endsWith(".lock.sqlite"); } catch { return false; }
      });
      const child = spawn("sleep", ["600"], { stdio: ["ignore", "ignore", "ignore", ...files] });
      writeSync(1, "orphan " + child.pid + "\\n");
    }
    writeSync(1, "held\\n");
    if (mode !== "" && mode !== "orphan") {
      readSync(0, Buffer.alloc(1));
      try {
        acquireVerifySlot(mode, host).release();
        writeSync(1, "held " + mode + "\\n");
      } catch (error) {
        writeSync(1, "refused: " + error.message + "\\n");
      }
    }
    readFileSync(0);
    slot.release();
    writeSync(1, "released\\n");`,
  python: `
import os, subprocess, sys, time
from tools import local_slot
from tools.local_slot import verify_slot
local_slot.read_text = lambda path: (
    "MemAvailable: " + os.environ.get("TEST_HOST_MEM_KIB", "") + " kB"
    if path.name == "meminfo" else "0.01 0 0"
)
said = False
def pause(seconds):
    global said
    if not said:
        print("busy", flush=True)
    said = True
    time.sleep(max(float(os.environ.get("TEST_POLL_MS", "20")) / 1000, seconds if os.environ.get("TEST_REAL_POLL") == "1" or seconds >= 0.35 else 0))
kind, mode = sys.argv[1:]
def memory():
    path = os.environ.get("TEST_MEMORY_READY")
    return (1 if path and not os.path.exists(path) else 0, 0)
host = {"sleep": pause, "memory": memory, "headroom": lambda: float("inf")}
with verify_slot(kind, **host):
    if mode == "orphan":
        table = "/proc/self/fd"
        files = [int(fd) for fd in (os.listdir(table) if os.path.exists(table) else ())
                 if os.path.realpath(f"{table}/{fd}").endswith(".lock.sqlite")]
        print("orphan", subprocess.Popen(["sleep", "600"], pass_fds=files).pid, flush=True)
    print("held", flush=True)
    if mode not in ("", "orphan"):
        os.read(0, 1)
        try:
            with verify_slot(mode, **host):
                print("held", mode, flush=True)
        except RuntimeError as error:
            print("refused:", error, flush=True)
    sys.stdin.read()
print("released", flush=True)`,
} as const;
// A lost slot shows as a wait that never ends.
const limit = { timeout: 60_000 };
type Language = keyof typeof workers;
const languages = ["node", "python"] as const;

// The command reads the real cgroup; hide its memory so a loaded host cannot hold the test.
const quiet = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (path, ...rest) => {
  if (String(path).endsWith("memory.max")) throw new Error("hidden");
  return read(path, ...rest);
};
syncBuiltinESMExports();`;
const slotCommand = ["--import", `data:text/javascript,${encodeURIComponent(quiet)}`, cli, "slot"];

function sandbox(t: TestContext, slots: number) {
  const dir = mkdtempSync(join(scratchRoot(), "local-slot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AO_VERIFY_SLOT_DIR: dir,
    AO_VERIFY_SLOTS: String(slots),
    AO_NATIVE_BUILD_SLOTS: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const name of [
    "CI",
    "AO_VERIFY_SLOT",
    "AO_VERIFY_SLOT_HELD",
    "AO_NATIVE_BUILD_SLOT_HELD",
    "AO_REPLAY_SLOT_HELD",
  ])
    Reflect.deleteProperty(env, name);
  return { dir, env };
}

function start(
  t: TestContext,
  env: NodeJS.ProcessEnv,
  language: Language,
  kind: string,
  mode = "",
  capture = false,
) {
  const [command, flags] =
    language === "node" ? [process.execPath, ["--input-type=module", "-e"]] : ["python3", ["-c"]];
  const child = spawn(command, [...flags, workers[language], kind, mode], {
    cwd: repository,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  if (!capture) child.stderr.resume();
  return { child, lines: createInterface({ input: child.stdout })[Symbol.asyncIterator]() };
}
type Worker = Pick<ReturnType<typeof start>, "lines">;

async function next(worker: Worker): Promise<string> {
  const line = await worker.lines.next();
  assert.ok(line.done !== true, "the worker stopped early");
  return line.value;
}

const exited = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
};

for (const [holderLanguage, waiterLanguage] of [
  ["node", "python"],
  ["python", "node"],
] as const)
  void test(
    `${waiterLanguage} names a live ${holderLanguage} holder and closes stderr on SIGTERM`,
    {
      ...limit,
      skip: process.platform !== "linux",
    },
    async (t) => {
      const { env } = sandbox(t, 1);
      const holder = start(t, env, holderLanguage, "verify");
      assert.equal(await next(holder), "held");
      const waiter = start(t, env, waiterLanguage, "verify", "", true);
      const lines = createInterface({ input: waiter.child.stderr })[Symbol.asyncIterator]();
      assert.equal(await next(waiter), "busy");
      assert.match(
        String((await lines.next()).value),
        new RegExp(`holders: pid ${holder.child.pid} \\(.*process age [0-9]+s\\)$`, "u"),
      );
      waiter.child.kill("SIGTERM");
      assert.equal((await lines.next()).done, true);
      await exited(waiter.child);
      assert.equal(waiter.child.signalCode, "SIGTERM");
      holder.child.stdin.end();
      assert.equal(await next(holder), "released");
    },
  );

void test(
  "a full stderr pipe keeps its nonblocking mode while Node waits",
  {
    ...limit,
    skip: process.platform !== "linux",
  },
  (t) => {
    const { env } = sandbox(t, 1);
    const result = spawnSync(
      "python3",
      [
        "-c",
        `
import os, select, sqlite3, subprocess, sys
from pathlib import Path

db = sqlite3.connect(Path(os.environ["AO_VERIFY_SLOT_DIR"]) / "slot-0.lock.sqlite", isolation_level=None)
db.execute("BEGIN IMMEDIATE")
reader, writer = os.pipe2(os.O_NONBLOCK)
try:
    while True:
        os.write(writer, b"x" * 4096)
except BlockingIOError:
    pass
with subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=writer, bufsize=0) as waiter:
    try:
        assert select.select([waiter.stdout], [], [], 10)[0]
        assert waiter.stdout.readline() == b"busy\\n"
        assert select.select([waiter.stdout], [], [], 10)[0]
        assert waiter.stdout.readline() == b"noticed\\n"
        db.close()
        waiter.stdin.close()
        assert waiter.stdout.readline() == b"held\\n"
        assert waiter.stdout.readline() == b"released\\n"
        assert not os.get_blocking(writer)
        os.read(reader, 65536)
        assert waiter.wait(timeout=10) == 0
    finally:
        if waiter.poll() is None:
            waiter.kill()
os.close(writer)
os.close(reader)
`,
        process.execPath,
        "--input-type=module",
        "-e",
        workers.node,
        "verify",
        "",
      ],
      {
        env: { ...env, TEST_FULL_STDERR: "1" },
        cwd: repository,
        encoding: "utf8",
        timeout: 25_000,
      },
    );
    assert.equal(result.status, 0, result.stderr || String(result.error));
  },
);

void test(
  "Node and Python contenders share the slots without a double hold or a loss",
  limit,
  async (t) => {
    const { dir, env } = sandbox(t, 2);
    const holding = [];
    for (const language of languages) {
      const holder = start(t, env, language, "verify");
      assert.equal(await next(holder), "held");
      holding.push(holder);
    }
    let waiting = Array.from({ length: 4 }, (_, i) =>
      start(t, env, languages[i % 2] ?? "node", "verify"),
    );
    assert.deepEqual(await Promise.all(waiting.map(next)), Array(4).fill("busy"));
    assert.deepEqual(
      readdirSync(dir)
        .filter((name) => name.endsWith(".lock.sqlite"))
        .toSorted(),
      ["slot-0.lock.sqlite", "slot-1.lock.sqlite"],
    );
    const pending = new Map(waiting.map((worker) => [worker, next(worker)]));
    for (let done = 0; done < 6; done += 1) {
      const worker = holding.shift();
      assert.ok(worker, "a free slot must reach a waiting contender");
      worker.child.stdin.end();
      assert.equal(await next(worker), "released");
      if (waiting.length === 0) continue;
      const winner = await Promise.race(
        waiting.map(async (candidate) => {
          assert.equal(await pending.get(candidate), "held");
          return candidate;
        }),
      );
      waiting = waiting.filter((candidate) => candidate !== winner);
      holding.push(winner);
    }
    assert.deepEqual([holding.length, waiting.length], [0, 0]);
  },
);

void test(
  "Node and Python share native-build headroom while both try to start",
  { ...limit, skip: process.platform !== "linux" },
  async (t) => {
    const { env } = sandbox(t, 1);
    const base = start(t, env, "python", "native-build");
    assert.equal(await next(base), "held");
    const contenders = languages.map((language) =>
      start(
        t,
        { ...env, AO_NATIVE_BUILD_SLOTS: "3", TEST_HOST_MEM_KIB: String(24 * 2 ** 20) },
        language,
        "native-build",
      ),
    );
    const ready = contenders.map(async (worker) => {
      const first = await next(worker);
      if (first === "busy") assert.equal(await next(worker), "held");
      else assert.equal(first, "held");
      return worker;
    });
    const winner = await Promise.race(ready);
    const probe = start(
      t,
      { ...env, AO_NATIVE_BUILD_SLOTS: "3", TEST_HOST_MEM_KIB: String(24 * 2 ** 20) },
      "python",
      "native-build",
    );
    assert.equal(await next(probe), "busy");
    probe.child.kill("SIGKILL");
    winner.child.stdin.end();
    assert.equal(await next(winner), "released");
    const waiting = (await Promise.all(ready)).find((worker) => worker !== winner);
    assert.ok(waiting);
    waiting.child.stdin.end();
    assert.equal(await next(waiting), "released");
    base.child.stdin.end();
    assert.equal(await next(base), "released");
  },
);

for (const kind of ["verify", "native-build", "replay"])
  for (const holder of languages)
    void test(
      `a killed ${holder} holder frees its ${kind} slot despite an orphan`,
      limit,
      async (t) => {
        const { env } = sandbox(t, 1);
        const owner = start(t, env, holder, kind, "orphan");
        const orphan = Number((await next(owner)).replace("orphan ", ""));
        t.after(() => process.kill(orphan, "SIGKILL"));
        assert.equal(await next(owner), "held");
        const other = start(t, env, holder === "node" ? "python" : "node", kind);
        assert.equal(await next(other), "busy");
        owner.child.kill("SIGKILL");
        await exited(owner.child);
        assert.equal(await next(other), "held");
        for (const language of languages) {
          const child = start(t, env, language, kind);
          assert.equal(await next(child), "busy");
          child.child.kill("SIGKILL");
        }
        assert.ok(process.kill(orphan, 0));
        other.child.stdin.end();
        assert.equal(await next(other), "released");
      },
    );

for (const [builder, replayer] of [languages, languages.toReversed()] as const)
  void test(
    `a ${builder} build and a ${replayer} replay that want each other's slot both end`,
    limit,
    async (t) => {
      const { env } = sandbox(t, 1);
      const build = start(t, env, builder, "native-build", "replay");
      const replay = start(t, env, replayer, "replay", "native-build");
      assert.deepEqual(await Promise.all([next(build), next(replay)]), ["held", "held"]);
      replay.child.stdin.write("x");
      assert.equal(await next(replay), "busy");
      build.child.stdin.write("x");
      assert.equal(
        await next(build),
        "refused: take the replay slot before the native-build slot, not while holding it",
      );
      build.child.stdin.end();
      assert.equal(await next(build), "released");
      assert.equal(await next(replay), "held native-build");
      replay.child.stdin.end();
      assert.equal(await next(replay), "released");
    },
  );

void test("the slot command runs under a slot at nice 10 and returns the exit code", limit, (t) => {
  const { dir, env } = sandbox(t, 1);
  const script = `
    const { getPriority } = require("node:os");
    console.log(getPriority(), process.env.AO_VERIFY_SLOT_HELD);
    process.exitCode = 7;`;
  const args = [...slotCommand, "--", process.execPath, "-e", script];
  const local = spawnSync(process.execPath, args, { env, encoding: "utf8" });
  assert.deepEqual(
    [local.status, local.stdout, local.stderr],
    [7, `${Math.max(10, getPriority())} 1\n`, ""],
  );
  assert.deepEqual(readdirSync(dir), ["slot-0.lock.sqlite"]);
  rmSync(join(dir, "slot-0.lock.sqlite"));
  const ci = spawnSync(process.execPath, args, { env: { ...env, CI: "true" }, encoding: "utf8" });
  assert.deepEqual([ci.status, ci.stdout, ci.stderr], [7, `${getPriority()} undefined\n`, ""]);
  assert.deepEqual(readdirSync(dir), []);
  const signal = [...slotCommand, "--", "sh", "-c", "kill -TERM $$"];
  assert.equal(spawnSync(process.execPath, signal, { env }).status, 143);
  const usage = spawnSync(process.execPath, [cli, "slot"], { env, encoding: "utf8" });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^usage: /u);
});

// The command prints the PID of a background process that ignores its terminal and its parent.
const background = 'sleep 600 >/dev/null 2>&1 & echo "$!"; ';
for (const [name, script, stop, status] of [
  ["stopping the slot command stops", `${background} wait`, true, 143],
  ["a command that ends stops", `${background} exit 3`, false, 3],
  [
    "a stopped command that ignores the signal still stops",
    `trap "" TERM; ${background} wait`,
    true,
    137,
  ],
] as const)
  void test(`${name} its descendants before the slot is free`, limit, async (t) => {
    const { env } = sandbox(t, 1);
    env["AO_SUPERVISOR_GRACE_MS"] = "300";
    const child = spawn(process.execPath, [...slotCommand, "--", "sh", "-c", script], {
      env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    t.after(() => child.kill("SIGKILL"));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const descendant = Number(await next({ lines }));
    const alive = () => {
      try {
        return process.kill(descendant, 0);
      } catch {
        return false;
      }
    };
    t.after(() => alive() && process.kill(descendant, "SIGKILL"));
    const other = start(t, env, "python", "verify");
    if (stop) {
      assert.equal(await next(other), "busy");
      child.kill("SIGTERM");
    }
    let line = await next(other);
    if (line === "busy") line = await next(other);
    assert.deepEqual([line, alive()], ["held", false]);
    await exited(child);
    assert.equal(child.exitCode, status);
  });

for (const kind of ["verify", "native-build", "replay"])
  void test(`N1: the first ${kind} waiter gets the slot when memory clears`, limit, async (t) => {
    const { dir, env } = sandbox(t, 1);
    const ready = join(dir, "memory-ready");
    env["TEST_MEMORY_READY"] = ready;
    const first = start(t, { ...env, TEST_POLL_MS: "180" }, "python", kind);
    assert.equal(await next(first), "busy");
    const second = start(t, env, "node", kind);
    assert.equal(await next(second), "busy");
    writeFileSync(ready, "");
    await finishInOrder(first, second);
  });

async function finishInOrder(first: ReturnType<typeof start>, second: ReturnType<typeof start>) {
  const winner = await Promise.race([
    next(first).then(() => first),
    next(second).then(() => second),
  ]);
  assert.equal(winner.child.pid, first.child.pid, "the older waiter should win");
  first.child.stdin.end();
  assert.equal(await next(first), "released");
  second.child.stdin.end();
  assert.equal(await next(second), "released");
}

void test(
  "F1: a later waiter can use a slot outside the first waiter's limit",
  limit,
  async (t) => {
    const { env } = sandbox(t, 1);
    const holder = start(t, env, "python", "verify");
    assert.equal(await next(holder), "held");
    const first = start(t, env, "node", "verify", "", true);
    assert.equal(await next(first), "busy");
    const notice = createInterface({ input: first.child.stderr })[Symbol.asyncIterator]();
    assert.match(await next({ lines: notice }), /; 1 waiting; holders:/u);
    const second = start(t, { ...env, AO_VERIFY_SLOTS: "2" }, "python", "verify");
    let line = await next(second);
    if (line === "busy") line = await next(second);
    assert.equal(line, "held");
    holder.child.stdin.end();
    assert.equal(await next(first), "held");
  },
);

void test("F2: a stopped waiter can be passed and keeps its place on resume", limit, async (t) => {
  const { env } = sandbox(t, 1);
  const holder = start(t, env, "python", "verify");
  assert.equal(await next(holder), "held");
  const first = start(t, { ...env, TEST_POLL_MS: "180" }, "python", "verify");
  assert.equal(await next(first), "busy");
  first.child.kill("SIGSTOP");
  const second = start(t, env, "node", "verify");
  assert.equal(await next(second), "busy");
  holder.child.stdin.end();
  const deadline = new AbortController();
  try {
    assert.equal(
      await Promise.race([next(second), delay(1500, "still waiting", { signal: deadline.signal })]),
      "held",
    );
  } finally {
    deadline.abort();
  }
  const third = start(t, env, "node", "verify");
  assert.equal(await next(third), "busy");
  first.child.kill("SIGCONT");
  second.child.stdin.end();
  await finishInOrder(first, third);
});

for (const state of ["file", "corrupt", "full"])
  void test(`R1: a ${state} queue preserves slot and memory admission`, limit, async (t) => {
    const { dir, env } = sandbox(t, 1);
    const queue = join(dir, ".queue-verify");
    if (state === "file") writeFileSync(queue, "");
    else if (state === "corrupt") {
      mkdirSync(queue);
      writeFileSync(join(queue, "invalid"), "");
    }
    const ready = join(dir, "memory-ready");
    const holder = start(t, env, "python", "verify");
    assert.equal(await next(holder), "held");
    const waiter = start(
      t,
      { ...env, TEST_MEMORY_READY: ready, TEST_QUEUE_FULL: state === "full" ? "1" : "" },
      "node",
      "verify",
    );
    assert.equal(await next(waiter), "busy");
    const probe = start(t, env, "node", "verify");
    assert.equal(await next(probe), "busy");
    holder.child.stdin.end();
    assert.equal(await next(probe), "held");
    probe.child.stdin.end();
    writeFileSync(ready, "");
    assert.equal(await next(waiter), "held");
  });

void test("S1: 40 waiters on four slots stay close to unordered throughput", limit, async (t) => {
  const measure = async (unordered: boolean): Promise<number> => {
    const { dir, env } = sandbox(t, 4);
    env["TEST_REAL_POLL"] = "1";
    if (unordered) writeFileSync(join(dir, ".queue-verify"), "");
    const holders = [];
    for (let i = 0; i < 4; i++) {
      const holder = start(t, env, "python", "verify");
      assert.equal(await next(holder), "held");
      holders.push(holder);
    }
    const waiters = Array.from({ length: 40 }, (_, i) =>
      start(t, env, languages[i % 2] ?? "node", "verify"),
    );
    assert.deepEqual(await Promise.all(waiters.map(next)), Array(40).fill("busy"));
    const started = performance.now();
    for (const holder of holders) holder.child.stdin.end();
    await Promise.all(
      waiters.map(async (waiter) => {
        assert.equal(await next(waiter), "held");
        await delay(1500);
        waiter.child.stdin.end();
        assert.equal(await next(waiter), "released");
      }),
    );
    return performance.now() - started;
  };
  const ordered = await measure(false);
  const baseline = await measure(true);
  t.diagnostic(`unordered ${Math.round(baseline)}ms, ordered ${Math.round(ordered)}ms`);
  assert.ok(ordered < baseline * 1.3, "ordering should add less than 30% elapsed time");
});
