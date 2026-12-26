import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { getPriority } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";

import { scratchRoot } from "../scratch-root.ts";

const repository = resolve(import.meta.dirname, "../../..");
const cli = resolve(import.meta.dirname, "../local-priority.ts");

// Each worker prints "busy" the first time every slot is taken, "held" once it owns one,
// and lets go when its input closes. "orphan" also leaves a child that inherits the slot file.
const workers = {
  node: `
    import { spawn } from "node:child_process";
    import { existsSync, readdirSync, readFileSync, readlinkSync, writeSync } from "node:fs";
    import { acquireVerifySlot } from ${JSON.stringify(cli)};
    let said = false;
    const slot = acquireVerifySlot(process.argv[1], { now: () => 0, memory: () => ({ share: 0, raw: 0, full: 0 }), sleep: () => {
      if (!said) writeSync(1, "busy\\n");
      said = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    } });
    if (process.argv[2] === "orphan") {
      const table = "/proc/self/fd";
      const files = !existsSync(table) ? [] : readdirSync(table).map(Number).filter((fd) => {
        try { return readlinkSync(table + "/" + fd).endsWith(".lock.sqlite"); } catch { return false; }
      });
      const child = spawn("sleep", ["600"], { stdio: ["ignore", "ignore", "ignore", ...files] });
      writeSync(1, "orphan " + child.pid + "\\n");
    }
    writeSync(1, "held\\n");
    readFileSync(0);
    slot.release();
    writeSync(1, "released\\n");`,
  python: `
import os, subprocess, sys, time
from tools.local_slot import verify_slot
said = False
def pause(_):
    global said
    if not said:
        print("busy", flush=True)
    said = True
    time.sleep(0.02)
with verify_slot(sys.argv[1], sleep=pause, memory=lambda: (0, 0, 0)):
    if sys.argv[2] == "orphan":
        table = "/proc/self/fd"
        files = [int(fd) for fd in (os.listdir(table) if os.path.exists(table) else ())
                 if os.path.realpath(f"{table}/{fd}").endswith(".lock.sqlite")]
        print("orphan", subprocess.Popen(["sleep", "600"], pass_fds=files).pid, flush=True)
    print("held", flush=True)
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
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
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
        .filter((name) => !name.endsWith("-journal"))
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

void test("stopping the slot command stops the command it runs", limit, async (t) => {
  const { env } = sandbox(t, 1);
  const args = [...slotCommand, "--", "sh", "-c", "echo $$; exec sleep 600"];
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  let stopped = false;
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const command = Number(await next({ lines }));
  t.after(() => {
    if (!stopped) process.kill(command, "SIGKILL");
  });
  const closed = once(child, "close");
  child.kill("SIGTERM");
  // The output closes only after both processes end.
  await closed;
  stopped = true;
  assert.equal(child.exitCode, 143);
});
