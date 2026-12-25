import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { holdLockDb } from "./lock-db.ts";

// The lock files Python (`orch_ledger._sqlite_lock`) and the engine (`holdLockDb`) take together.
const RETRO = "ledger.jsonl.retro.lock.sqlite";
const CLAIM = ".conversations.tick.json.lock.sqlite";
const PLAN_TICK = "work.tick.json.lock.sqlite";
const TURN = `${createHash("sha256").update("ci").digest("hex").slice(0, 32)}.json.lock.sqlite`;
const ITEMS = "work.md.items.lock.sqlite";
const LEDGER = "ledger.jsonl.write.lock.sqlite";
const USAGE = "ledger.jsonl.usage.jsonl.write.lock.sqlite";
const ALL = [RETRO, CLAIM, PLAN_TICK, TURN, ITEMS, LEDGER, USAGE];
const scripts = new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url)
  .pathname;
const module = new URL("./lock-db.ts", import.meta.url).href;
const ledger = `import os,sys; sys.path.insert(0, ${JSON.stringify(scripts)}); import orch_ledger\n`;
const short = { timeout: 60, min: 1_000, max: 2_000 };

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "lock-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const mode = (path: string): number => lstatSync(path).mode & 0o777;

function python(code: string, ...args: string[]): string {
  const run = spawnSync("python3", ["-B", "-c", ledger + code, ...args], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

const exited = (child: ChildProcess): Promise<number | null> =>
  new Promise((done, fail) => child.once("error", fail).once("exit", done));

await test("under umask 022 Python creates the lock and its journal 0600, and the engine takes it", (t) => {
  const dir = sandbox(t);
  for (const name of ALL) {
    const path = join(dir, name);
    const seen = python(
      `os.umask(0o022)
import sqlite3
path = sys.argv[1]
def connect(*args, **kwargs):
    db = sqlite3.connect(*args, **kwargs)
    def trace(statement):
        if statement == "COMMIT" and os.path.exists(path + "-journal"):
            print(*(oct(os.stat(path + s).st_mode & 0o777) for s in ("", "-journal")))
    db.set_trace_callback(trace)
    return db
orch_ledger._open_lock_db(connect, path).close()`,
      path,
    );
    assert.equal(seen, "0o600 0o600\n", "the journal existed while the schema was written");
    const held = holdLockDb(path);
    assert.equal(held.journalMode, "delete");
    held.release();
    assert.equal(mode(path), 0o600);
  }
});

await test("a journal left by a killed Python writer is private and recovered by the engine", (t) => {
  const path = join(sandbox(t), RETRO);
  python(
    `os.umask(0o022)
import sqlite3
db = orch_ledger._open_lock_db(sqlite3.connect, sys.argv[1])
db.execute("PRAGMA cache_size=1"); db.execute("CREATE TABLE extra(x)")
db.execute("INSERT INTO extra SELECT randomblob(4000) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200) SELECT i FROM n)")
sys.stdout.flush(); os._exit(0)`,
    path,
  );
  assert.equal(mode(path + "-journal"), 0o600);
  const held = holdLockDb(path);
  assert.equal(held.db.prepare("SELECT count(*) AS n FROM sqlite_schema").get()?.n, 1);
  held.release();
});

await test("each runtime excludes the other on the same file", (t) => {
  const path = join(sandbox(t), RETRO);
  const attempt = `orch_ledger._LOCK_DB_TIMEOUT_SECONDS = 0.05
try:
    with orch_ledger._sqlite_lock(sys.argv[1]): print("free")
except OSError: print("busy")`;
  const held = holdLockDb(path);
  assert.equal(python(attempt, path), "busy\n");
  assert.throws(() => holdLockDb(path, short));
  held.release();
  assert.equal(python(attempt, path), "free\n");
});

const WORKER = {
  py: `import time
for _ in range(int(sys.argv[3])):
    with orch_ledger._sqlite_lock(sys.argv[1]):
        n = int(open(sys.argv[2]).read()); time.sleep(0.0005); open(sys.argv[2], "w").write(str(n + 1))`,
  ts: `import { readFileSync, writeFileSync } from "node:fs";
import { holdLockDb } from ${JSON.stringify(module)};
const [path, counter, rounds] = process.argv.slice(1);
for (let i = 0; i < Number(rounds); i++) {
  const held = holdLockDb(path);
  const n = Number(readFileSync(counter, "utf8"));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 0.5);
  writeFileSync(counter, String(n + 1));
  held.release();
}`,
};

for (const name of ALL)
  await test(`Python and engine writers together lose no update under ${name}`, async (t) => {
    const dir = sandbox(t);
    const args = [join(dir, name), join(dir, "counter"), "25"];
    writeFileSync(join(dir, "counter"), "0");
    const workers = Array.from({ length: 4 }, () => [
      spawn("python3", ["-B", "-c", ledger + WORKER.py, ...args], { stdio: "inherit" }),
      spawn(process.execPath, ["--input-type=module", "-e", WORKER.ts, ...args], {
        stdio: "inherit",
      }),
    ]).flat();
    assert.deepEqual(
      await Promise.all(workers.map(exited)),
      workers.map(() => 0),
    );
    assert.equal(readFileSync(join(dir, "counter"), "utf8"), "200");
  });

const NOW = ["--now", "2026-03-04T05:06:07Z"];
const PLAN = `# Plan

## Current state
Owner thread: t-1

| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a | First | pending |  | no |  |  |  |  |
`;
const callers: [lock: string, args: string[]][] = [
  [CLAIM, ["tick", "--plans-dir", "plans", "--snapshot", "s.json", ...NOW]],
  [PLAN_TICK, ["tick", "plans/work.threads.json", ...NOW]],
  [
    RETRO,
    ["retro-check", "--repo", "demo-app", "--claim", "c", "--target-repo", "team/skill"].concat(
      "--upstream",
      "https://github.com/team/demo-app/issues/1",
      NOW,
    ),
  ],
  [TURN, ["operator-turn", "acquire", "--resource", "ci", "--owner", "o", "--operation", "x"]],
  [ITEMS, ["item", "plans/work.md", "a", "--note", "n", ...NOW]],
  [ITEMS, ["pause", "--plan", "plans/work.md", "--reason", "r", ...NOW]],
  [ITEMS, ["plan", "close", "plans/work.md", "--note", "n", ...NOW]],
  [LEDGER, ["log", "--event", "friction", "--repo", "r", "--ref", "i", "--note", "n", ...NOW]],
  [LEDGER, ["usage", "--from", "manual", "--run-id", "1", "--role", "reviewer", ...NOW]],
];
const quiet = [TURN, ITEMS, LEDGER];
const folders: Record<string, string> = { [RETRO]: ".", [LEDGER]: ".", [TURN]: "operator-turns" };

for (const [name, args] of callers)
  await test(`orch.py ${args.slice(0, 2).join(" ")} waits while the engine holds ${name}`, async (t) => {
    const dir = sandbox(t);
    mkdirSync(join(dir, "plans"));
    writeFileSync(join(dir, "s.json"), '{"threads": []}\n');
    writeFileSync(
      join(dir, "plans/work.threads.json"),
      '{"schema_version": 1, "repo": "demo-app", "threads": []}\n',
    );
    if (args[0] === "usage")
      writeFileSync(join(dir, "assets.yaml"), "preferences:\n  ledger:\n    usage_enabled: true\n");
    if (name === ITEMS) writeFileSync(join(dir, "plans/work.md"), PLAN);
    const folder = join(dir, folders[name] ?? "plans");
    mkdirSync(folder, { recursive: true });
    const lock = join(folder, name);
    const held = holdLockDb(lock);
    const child = spawn("python3", ["-B", join(scripts, "orch.py"), ...args], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        AGENT_ORCHESTRATION_ASSETS: join(dir, "assets.yaml"),
        _AO_HANDED_OFF: "1",
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += String(chunk)));
    const done = exited(child);
    try {
      const first = await Promise.race([
        done.then(() => "exited"),
        new Promise((wake) => setTimeout(wake, 1500, "waiting")),
      ]);
      assert.equal(first, "waiting", out);
    } finally {
      held.release();
    }
    const code = await done;
    if (quiet.includes(name)) assert.equal(code, 0, out);
    assert.ok(!out.includes("restore access"), out);
    assert.ok(existsSync(lock), "the permanent lock database stays");
  });

function rewrite(path: string, sql: string): void {
  if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600 });
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
}

await test("both runtimes refuse a link, a FIFO, a shared mode, a read-only file and a foreign schema", (t) => {
  const dir = sandbox(t);
  const target = join(dir, "target");
  writeFileSync(target, "", { mode: 0o600 });
  const unsafe: Record<string, (path: string) => void> = {
    link: (path) => symlinkSync(target, path),
    dangling: (path) => symlinkSync(join(dir, "gone"), path),
    hardlink: (path) => {
      writeFileSync(path, "", { mode: 0o600 });
      linkSync(path, path + ".twin");
    },
    fifo: (path) => assert.equal(spawnSync("mkfifo", ["-m", "600", path]).status, 0),
    folder: (path) => mkdirSync(path, { mode: 0o700 }),
    "mode 0644": (path) => {
      writeFileSync(path, "");
      chmodSync(path, 0o644);
    },
    "mode 0400": (path) => {
      holdLockDb(path).release();
      chmodSync(path, 0o400);
    },
    "other schema": (path) => rewrite(path, "CREATE TABLE other(x)"),
    "other version": (path) => rewrite(path, "PRAGMA user_version=2"),
    "empty guard": (path) => {
      holdLockDb(path).release();
      rewrite(path, "DELETE FROM guard");
    },
    "read-only journal": (path) => writeFileSync(path + "-journal", "", { mode: 0o400 }),
    "write-only wal": (path) => writeFileSync(path + "-wal", "", { mode: 0o200 }),
    garbage: (path) => writeFileSync(path, "x".repeat(4096), { mode: 0o600 }),
    "journal link": (path) => symlinkSync(target, path + "-journal"),
    "journal mode": (path) => {
      writeFileSync(path + "-journal", "");
      chmodSync(path + "-journal", 0o644);
    },
  };
  for (const [name, prepare] of Object.entries(unsafe)) {
    const path = join(dir, name.replace(" ", "-") + ".lock.sqlite");
    prepare(path);
    assert.throws(() => holdLockDb(path, short), name);
    const refused = `try:
    with orch_ledger._sqlite_lock(sys.argv[1]): print("held")
except OSError: print("refused")`;
    assert.equal(python(refused, path), "refused\n", name);
  }
  assert.equal(existsSync(join(dir, "gone")), false);
});

// Python holds the Items lock, lends it to an engine child, and keeps it after the child exits. A
// third process sees it busy throughout, so neither child nor parent dropped the POSIX lock.
await test("an engine child writes under the Items lock its Python parent holds", (t) => {
  const dir = sandbox(t);
  const plan = join(dir, "work.md");
  const planLock = new URL("../../plan-catalog/lock.ts", import.meta.url).href;
  const child = `import { withPlanLock } from ${JSON.stringify(planLock)};
withPlanLock(process.argv[1], () => withPlanLock(process.argv[1], () => console.log("inside")));`;
  const probe = `import { tryLockDb } from ${JSON.stringify(module)};
console.log(tryLockDb(process.argv[1]) === undefined ? "busy" : "free");`;
  const code = `import subprocess
node, child, probe, plan = sys.argv[1:]
path = plan + ".items.lock.sqlite"
run = lambda code, arg, **kw: subprocess.run([node, "--input-type=module", "-e", code, arg], capture_output=True, text=True, timeout=20, **kw)
fds = lambda: len(os.listdir("/dev/fd"))
before = fds()
assert orch_ledger._shared_lock_fd(path) is None
with orch_ledger._sqlite_lock(path):
    for _ in range(2):
        fd = orch_ledger._shared_lock_fd(path)
        done = run(child, plan, pass_fds=(fd,), env={**os.environ, "AO_PLAN_LOCK_FD": str(fd)})
        print(done.stdout.strip() or done.stderr, run(probe, path).stdout.strip())
print(run(probe, path).stdout.strip(), fds() - before, orch_ledger._shared_lock_fd(path))`;
  assert.equal(
    python(code, process.execPath, child, probe, plan),
    "inside busy\ninside busy\nfree 0 None\n",
  );
});
