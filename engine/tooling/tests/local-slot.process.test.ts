import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { getPriority } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";

import { scratchRoot } from "../scratch-root.ts";

const repository = resolve(import.meta.dirname, "../../..");
const cli = resolve(import.meta.dirname, "../local-priority.ts");

// Each worker prints "busy" the first time every slot is taken, "held" once it owns one,
// and lets go when its input closes. "orphan" also leaves a child that inherits the slot file.
// A kind as the mode asks for that second slot after the first input line.
const workers = {
  node: `
    import { spawn } from "node:child_process";
    import { existsSync, readdirSync, readFileSync, readlinkSync, readSync, writeSync } from "node:fs";
    import { join } from "node:path";
    import { DatabaseSync } from "node:sqlite";
    import { acquireVerifySlot } from ${JSON.stringify(cli)};
    let said = false;
    const host = { readHostFile: (path) => path === "/proc/meminfo"
      ? "MemAvailable: " + process.env.TEST_HOST_MEM_KIB + " kB" : "0.01 0 0",
      now: () => 0, memory: () => ({ share: 0, full: 0 }), headroom: () => Infinity, sleep: () => {
      if (!said) writeSync(1, "busy\\n");
      said = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    } };
    const [, kind, mode] = process.argv;
    if (mode === "legacy") {
      const name = kind === "verify" ? "slot-0" : kind;
      const db = new DatabaseSync(join(process.env.AO_VERIFY_SLOT_DIR, name + ".lock.sqlite"));
      db.exec("BEGIN IMMEDIATE");
      writeSync(1, "held\\n");
      readFileSync(0);
      db.close();
      writeSync(1, "released\\n");
      process.exit(0);
    }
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
def pause(_):
    global said
    if not said:
        print("busy", flush=True)
    said = True
    time.sleep(0.02)
kind, mode = sys.argv[1:]
host = {"sleep": pause, "memory": lambda: (0, 0), "headroom": lambda: float(os.environ.get("TEST_HEADROOM", "inf"))}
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
) {
  const [command, flags] =
    language === "node" ? [process.execPath, ["--input-type=module", "-e"]] : ["python3", ["-c"]];
  const child = spawn(command, [...flags, workers[language], kind, mode], {
    cwd: repository,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  return {
    child,
    lines: createInterface({ input: child.stdout })[Symbol.asyncIterator](),
    notices: createInterface({ input: child.stderr })[Symbol.asyncIterator](),
  };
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

void test(
  "Node and Python contenders share the slots without a double hold or a loss",
  limit,
  async (t) => {
    const { dir, env } = sandbox(t, 2);
    const contenders = Array.from({ length: 6 }, (_, i) =>
      start(t, env, languages[i % 2] ?? "node", "verify"),
    );
    const first = await Promise.all(contenders.map(next));
    const holding = contenders.filter((_, i) => first[i] === "held");
    let waiting = contenders.filter((_, i) => first[i] === "busy");
    assert.deepEqual([holding.length, waiting.length], [2, 4]);
    assert.deepEqual(
      readdirSync(dir)
        .filter((name) => name.endsWith(".lock.sqlite"))
        .toSorted(),
      ["slot-0.lock.sqlite", "slot-1.lock.sqlite"],
    );
    const pending = new Map(waiting.map((worker) => [worker, next(worker)]));
    for (let done = 0; done < contenders.length; done += 1) {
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

for (const [kind, first, last] of [
  ["verify", "node", "python"],
  ["native-build", "python", "node"],
] as const)
  void test(
    `${kind} admits live tickets in FIFO order behind a legacy holder`,
    limit,
    async (t) => {
      const { dir, env } = sandbox(t, 1);
      const legacy = start(t, env, "node", kind, "legacy");
      assert.equal(await next(legacy), "held");

      // An interrupted registration can leave a numbered directory without its lifetime lock.
      const queue = join(dir, `.queue-${kind}`);
      mkdirSync(join(queue, "1"), { recursive: true, mode: 0o700 });
      const head = start(t, env, first, kind);
      assert.equal(await next(head), "busy");
      head.child.kill("SIGSTOP");

      const dead = start(t, env, last, kind);
      assert.equal(await next(dead), "busy");
      dead.child.kill("SIGKILL");
      await exited(dead.child);

      legacy.child.stdin.end();
      assert.equal(await next(legacy), "released");
      const tail = start(t, env, last, kind);
      assert.equal(await next(tail), "busy");
      assert.match(await next({ lines: head.notices }), /queue position 1;.*holder unknown/u);
      assert.match(await next({ lines: tail.notices }), /queue position 2;.*holders: none/u);
      head.child.kill("SIGCONT");
      assert.equal(await next(head), "held");
      head.child.stdin.end();
      assert.equal(await next(head), "released");
      assert.equal(await next(tail), "held");
      tail.child.stdin.end();
      assert.equal(await next(tail), "released");
      assert.deepEqual(readdirSync(queue).toSorted(), ["duration", "gate.sqlite"]);
    },
  );

void test(
  "killing the front waiter hands the free slot to the next live ticket",
  limit,
  async (t) => {
    const { env } = sandbox(t, 1);
    const holder = start(t, env, "python", "verify");
    assert.equal(await next(holder), "held");
    const front = start(t, env, "node", "verify");
    assert.equal(await next(front), "busy");
    front.child.kill("SIGSTOP");
    const nextInLine = start(t, env, "python", "verify");
    assert.equal(await next(nextInLine), "busy");
    holder.child.stdin.end();
    assert.equal(await next(holder), "released");
    front.child.kill("SIGKILL");
    await exited(front.child);
    assert.equal(await next(nextInLine), "held");
    nextInLine.child.stdin.end();
    assert.equal(await next(nextInLine), "released");
  },
);

for (const mode of ["narrow", "stopped"] as const)
  void test(
    `a Node waiter can pass a ${mode} Python ticket without removing it`,
    limit,
    async (t) => {
      const { dir, env } = sandbox(t, 1);
      const holder = start(t, env, "node", "verify", "legacy");
      assert.equal(await next(holder), "held");
      const first = start(t, env, "python", "verify");
      assert.equal(await next(first), "busy");
      if (mode === "stopped") {
        first.child.kill("SIGSTOP");
        const entry = join(dir, ".queue-verify", "1");
        if (readdirSync(entry).includes("waiter.json")) {
          // Advance the heartbeat age without adding a real-time sleep.
          const record = join(entry, "waiter.json");
          const waiter = JSON.parse(readFileSync(record, "utf8")) as { heartbeat: number };
          writeFileSync(record, JSON.stringify({ ...waiter, heartbeat: Date.now() - 3_000 }));
        }
      }
      const second = start(
        t,
        { ...env, AO_VERIFY_SLOTS: mode === "narrow" ? "2" : "1" },
        "node",
        "verify",
      );
      if (mode === "stopped") {
        assert.equal(await next(second), "busy");
        assert.ok(
          (await next({ lines: second.notices })).includes(
            `no recent heartbeat: pid ${first.child.pid}`,
          ),
        );
        holder.child.stdin.end();
        assert.equal(await next(holder), "released");
      }
      assert.equal(await next(second), "held");
      if (mode === "stopped") first.child.kill("SIGCONT");
      second.child.stdin.end();
      assert.equal(await next(second), "released");
      if (mode === "narrow") {
        holder.child.stdin.end();
        assert.equal(await next(holder), "released");
      }
      assert.equal(await next(first), "held");
      first.child.stdin.end();
      assert.equal(await next(first), "released");
    },
  );

void test(
  "another native build can pass a ticket with insufficient concurrent headroom",
  { ...limit, skip: process.platform !== "linux" },
  async (t) => {
    const { env } = sandbox(t, 1);
    Object.assign(env, { AO_NATIVE_BUILD_SLOTS: "2", TEST_HOST_MEM_KIB: String(48 * 2 ** 20) });
    const holder = start(t, env, "node", "native-build", "legacy");
    assert.equal(await next(holder), "held");
    const blocked = start(t, { ...env, TEST_HEADROOM: "0" }, "python", "native-build");
    assert.equal(await next(blocked), "busy");
    const ready = start(t, env, "node", "native-build");
    assert.equal(await next(ready), "held");
    ready.child.stdin.end();
    assert.equal(await next(ready), "released");
    holder.child.stdin.end();
    assert.equal(await next(holder), "released");
    assert.equal(await next(blocked), "held");
    blocked.child.stdin.end();
    assert.equal(await next(blocked), "released");
  },
);

for (const [owner, contender] of [languages, languages.toReversed()] as const)
  void test(
    `a ${contender} waiter reports its ${owner} holder and uses cross-language history`,
    limit,
    async (t) => {
      const { dir, env } = sandbox(t, 1);
      const holder = start(t, env, owner, "verify");
      assert.equal(await next(holder), "held");
      writeFileSync(join(dir, ".queue-verify", "duration"), "[60000]\n");
      const waiter = start(t, env, contender, "verify");
      assert.equal(await next(waiter), "busy");
      const message = await next({ lines: waiter.notices });
      assert.ok(message.includes(`pid ${holder.child.pid}`));
      assert.match(message, /\("(node|python[0-9.]*)", [0-9]+s\); estimated wait ~[0-9]+s/u);
      holder.child.stdin.end();
      assert.equal(await next(holder), "released");
      assert.equal(await next(waiter), "held");
      waiter.child.stdin.end();
      assert.equal(await next(waiter), "released");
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
  assert.deepEqual(readdirSync(dir).toSorted(), [".queue-verify", "slot-0.lock.sqlite"]);
  rmSync(join(dir, "slot-0.lock.sqlite"));
  const ci = spawnSync(process.execPath, args, { env: { ...env, CI: "true" }, encoding: "utf8" });
  assert.deepEqual([ci.status, ci.stdout, ci.stderr], [7, `${getPriority()} undefined\n`, ""]);
  assert.deepEqual(readdirSync(dir), [".queue-verify"]);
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
