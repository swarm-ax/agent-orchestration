import assert from "node:assert/strict";
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs, {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import {
  ARCHIVE,
  HELD,
  LIVE,
  LOCK,
  RELEASE,
  compared,
  port,
  python,
  sandbox,
  tree,
  type Box,
  type Segments,
} from "../../../tooling/process-fixtures/retro-release.fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { safeEndStdin, waitForClose } from "../../../tooling/test-child.ts";
import { busy } from "../../index-store/locks.ts";

// Lock state             Answer after taking the lock                    Forbidden effect
// Missing, no match      Refuse (1), create the same lock as Python       Host ID, ledger, append lock
// Missing or empty       Release (0), or report already released/expired  Append twice or use a stale scan
// New lock races us      Wait and decide again under that same lock       Fallback or a second lock
// Initialized            Preserve the existing release and no-op routes   Require a writable parent for a no-op
// Unsafe/uncreatable     Defer before any lock is opened                   Any filesystem change
// Unsupported input      Defer before initializing a lock                 Create a lock to test eligibility
// Failure after effect   Report native failure (1)                       Fallback or replay

const LEDGER = "ledger.jsonl";
const lstat = lstatSync;
const list = readdirSync;
const exec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")?.value as (
  this: DatabaseSync,
  sql: string,
) => void;
const missing = {
  exitCode: 1,
  stdout: "action: pass the reservation's --dispatch ref and its --claim if it has one\n",
  stderr: "",
};
const released = {
  exitCode: 0,
  stdout: "ok: released dispatch reservation for 12\n",
  stderr: "",
};

function boxes(t: TestContext, segments: Segments, locked = false): [Box, Box] {
  const pair: [Box, Box] = [sandbox(segments, locked), sandbox(segments, locked)];
  t.after(() => {
    for (const { root } of pair) rmSync(root, { recursive: true, force: true });
  });
  return pair;
}

function hasSameAnswer(mine: Box, real: Box, path = ""): void {
  const args = (box: Box): string[] =>
    path === "" ? RELEASE : [...RELEASE, "--ledger", join(box.cfg, path)];
  assert.deepEqual(port(mine, args(mine)), { status: "handled", ...python(real, args(real)) });
  assert.deepEqual(compared(mine), compared(real));
}

for (const [name, segments] of [
  ["absent ledger", {}],
  ["unrelated active row", { [LEDGER]: HELD.replace('"c-1"', '"c-2"') }],
  ["unrelated archive", { [ARCHIVE]: HELD.replace('"c-1"', '"c-2"') }],
] satisfies [string, Segments][])
  void test(`refusal adds only the Python lock (0600): ${name}`, (t) => {
    const [mine, real] = boxes(t, segments);
    const before = compared(mine);
    assert.deepEqual(python(real, RELEASE), missing);
    const expected = compared(real);
    const lock = expected[`cfg/${LOCK}`];
    assert.equal(lock?.startsWith("file 600 SQLite format 3"), true);
    assert.deepEqual(expected, { ...before, [`cfg/${LOCK}`]: lock });
    assert.deepEqual(port(mine, RELEASE), { status: "handled", ...missing });
    assert.deepEqual(compared(mine), expected);
  });

for (const [name, segments] of [
  ["a live reservation in the archive", { [ARCHIVE]: HELD, [LEDGER]: "" }],
  ["an already released reservation", { [LEDGER]: HELD.replace('"reserved"', '"released"') }],
  ["an expired reservation", { [LEDGER]: HELD.replace("T13:00", "T11:30") }],
  ["a private empty lock", { [LEDGER]: HELD, [LOCK]: "" }],
] satisfies [string, Segments][])
  void test(`initializes the lock like Python for ${name}`, (t) => {
    const [mine, real] = boxes(t, segments);
    if (LOCK in segments) for (const box of [mine, real]) chmodSync(join(box.cfg, LOCK), 0o600);
    hasSameAnswer(mine, real);
  });

void test("a missing ledger directory is created like Python", (t) => {
  hasSameAnswer(...boxes(t, {}), "nested/missing/ledger.jsonl");
});

void test("directory aliases use the same lock as the real path", (t) => {
  const [mine, real] = boxes(t, { [LEDGER]: HELD });
  for (const box of [mine, real]) symlinkSync(".", join(box.cfg, "alias"));
  hasSameAnswer(mine, real, "alias/ledger.jsonl");
});

void test("an initialized lock permits a refusal in a directory that cannot create files", (t) => {
  const [mine, real] = boxes(t, {}, true);
  for (const box of [mine, real]) chmodSync(box.cfg, 0o500);
  try {
    assert.deepEqual(port(mine, RELEASE), { status: "handled", ...missing });
    assert.deepEqual(python(real, RELEASE), missing);
    assert.deepEqual(compared(mine), compared(real));
  } finally {
    for (const box of [mine, real]) chmodSync(box.cfg, 0o700);
  }
});

void test("an unsupported match defers before initializing a missing or empty lock", (t) => {
  const row = HELD.replace("{", '{"weight":1.0,');
  const pair = boxes(t, { [LEDGER]: row });
  writeFileSync(join(pair[1].cfg, LOCK), "", { mode: 0o600 });
  for (const box of pair) {
    const before = compared(box);
    assert.equal(port(box, RELEASE).status, "defer");
    assert.deepEqual(compared(box), before);
  }
});

function dispatch(box: Box): void {
  const argv = ["--repo", "demo", "--dispatch", "12", "--claim", "c-1"];
  assert.equal(python(box, argv, LIVE).exitCode, 0);
}

function mockFs(t: TestContext): () => void {
  syncBuiltinESMExports();
  const restore = (): void => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
  t.after(restore);
  return restore;
}

void test("a Python dispatch beats release to a new lock and its reservation is released", (t) => {
  const [mine, real] = boxes(t, { [LEDGER]: "" });
  const lock = join(mine.cfg, LOCK);
  let listed = false;
  let raced = false;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof readdirSync>) => {
    if (args[0] === mine.cfg) listed = true;
    return list(...args);
  });
  t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstatSync>) => {
    if (args[0] === lock && listed && !raced) {
      raced = true;
      dispatch(mine);
    }
    return lstat(...args);
  });
  const restore = mockFs(t);
  const answer = port(mine, RELEASE);
  restore();
  assert.ok(raced);
  dispatch(real);
  assert.deepEqual(python(real, RELEASE), released);
  assert.deepEqual(answer, { status: "handled", ...released });
  assert.deepEqual(compared(mine), compared(real));
});

void test("release reuses the lock that wins the exclusive-create race", (t) => {
  const [mine, real] = boxes(t, { [LEDGER]: "" });
  const lock = join(mine.cfg, LOCK);
  const open = fs.openSync;
  let raced = false;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (
      args[0] === lock &&
      typeof args[1] === "number" &&
      (args[1] & fs.constants.O_EXCL) !== 0 &&
      !raced
    ) {
      raced = true;
      dispatch(mine);
    }
    return open(...args);
  });
  const restore = mockFs(t);
  const answer = port(mine, RELEASE);
  restore();
  assert.ok(raced);
  dispatch(real);
  assert.deepEqual(python(real, RELEASE), released);
  assert.deepEqual(answer, { status: "handled", ...released });
  assert.deepEqual(compared(mine), compared(real));
});

void test("a release cannot decide after the named lock is replaced", (t) => {
  const [mine, real] = boxes(t, { [LEDGER]: HELD }, true);
  const replace = (box: Box): void => {
    const path = join(box.cfg, LOCK);
    renameSync(path, path + ".old");
    writeFileSync(path, "", { mode: 0o600 });
  };
  let replaced = false;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string): void {
    exec.call(this, sql);
    if (sql === "BEGIN IMMEDIATE" && !replaced) {
      replaced = true;
      replace(mine);
    }
  });
  assert.equal(port(mine, RELEASE).status, "defer");
  assert.ok(replaced);
  replace(real);
  assert.deepEqual(compared(mine), compared(real));
});

const sqlite = ["-u", "-m", "sqlite3"];
const sqliteShell = spawnSync("python3", [...sqlite, "--version"], { encoding: "utf8" });
const sqliteShellAction = "run this test with Python 3.12 or newer for its SQLite shell";
const begin = "BEGIN IMMEDIATE";
const lockSql = `PRAGMA busy_timeout=0;\n${begin};\n`;

void test(
  "release retries an actual SQLite contention with a Python holder",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async (t) => {
    assert.equal(sqliteShell.status, 0, sqliteShellAction);
    const [mine, real] = boxes(t, { [LEDGER]: "" });
    assert.deepEqual(python(mine, RELEASE), missing);
    assert.deepEqual(python(real, RELEASE), missing);
    const holder = spawn("python3", [...sqlite, join(mine.cfg, LOCK)], {
      env: mine.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const close = waitForClose(holder);
    t.after(async () => {
      safeEndStdin(holder);
      await close;
    });
    let output = "";
    let stderr = "";
    holder.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    await Promise.race([
      new Promise<void>((resolve) => {
        holder.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes("('held',)")) resolve();
        });
        holder.stdin.write(lockSql + "SELECT 'held';\n");
      }),
      close.then(() => assert.fail(stderr)),
    ]);
    let contended = false;
    t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string): void {
      try {
        exec.call(this, sql);
      } catch (error) {
        if (sql === begin && busy(error) && !contended) {
          contended = true;
          writeFileSync(join(mine.cfg, LEDGER), HELD);
          safeEndStdin(holder, "ROLLBACK;\n");
        }
        throw error;
      }
    });
    const answer = port(mine, RELEASE);
    assert.ok(contended, "release must observe a busy SQLite transaction");
    assert.equal((await close).code, 0);
    assert.ok(!stderr.includes("Error:") && !stderr.includes("Exception:"), stderr);
    writeFileSync(join(real.cfg, LEDGER), HELD);
    assert.deepEqual(python(real, RELEASE), released);
    assert.deepEqual(answer, { status: "handled", ...released });
    assert.deepEqual(compared(mine), compared(real));
  },
);

void test("Python cannot acquire the lock the release just initialized", (t) => {
  assert.equal(sqliteShell.status, 0, sqliteShellAction);
  const [mine, real] = boxes(t, { [LEDGER]: HELD });
  const lock = join(mine.cfg, LOCK);
  let probe: SpawnSyncReturns<string> | undefined;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof readdirSync>) => {
    if (
      args[0] === mine.cfg &&
      probe === undefined &&
      (lstatSync(lock, { throwIfNoEntry: false })?.size ?? 0) > 0
    )
      probe = spawnSync("python3", [...sqlite, lock], {
        env: mine.env,
        encoding: "utf8",
        input: lockSql,
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
    return list(...args);
  });
  const restore = mockFs(t);
  const answer = port(mine, RELEASE);
  restore();
  assert.equal(probe?.stderr.includes("database is locked"), true);
  assert.deepEqual(answer, { status: "handled", ...released });
  assert.deepEqual(python(mine, RELEASE), released);
  assert.deepEqual(python(real, RELEASE), released);
  assert.deepEqual(compared(mine), compared(real));
});

void test("a sync failure after appending reports a native failure and leaves one release", (t) => {
  const [mine, real] = boxes(t, { [LEDGER]: HELD });
  const path = join(mine.cfg, LEDGER);
  const sync = fs.fsyncSync;
  let faulted = false;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (!faulted && fs.readFileSync(path, "utf8").includes('"reservation_state":"released"')) {
      faulted = true;
      throw new Error("injected sync failure");
    }
    sync(fd);
  });
  const restore = mockFs(t);
  const answer = port(mine, RELEASE);
  restore();
  assert.ok(faulted);
  assert.deepEqual(answer, {
    status: "handled",
    exitCode: 1,
    stdout: "action: restore access to the retro ledger and rerun retro-check\n",
    stderr: "",
  });
  assert.deepEqual(python(real, RELEASE), released);
  assert.deepEqual(port(mine, RELEASE), { status: "handled", ...released });
  assert.deepEqual(compared(mine), compared(real));
});

void test("a layout change after creating the lock fails natively before appending", (t) => {
  const [mine, real] = boxes(t, { [LEDGER]: HELD });
  const side = "ledger.jsonl.order";
  const lock = join(mine.cfg, LOCK);
  let changed = false;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof readdirSync>) => {
    if (
      !changed &&
      args[0] === mine.cfg &&
      lstatSync(lock, { throwIfNoEntry: false }) !== undefined
    ) {
      changed = true;
      writeFileSync(join(mine.cfg, side), "");
    }
    return list(...args);
  });
  const restore = mockFs(t);
  const answer = port(mine, RELEASE);
  restore();
  assert.ok(changed);
  assert.equal(answer.status, "handled");
  assert.equal(answer.exitCode, 1);
  assert.ok(answer.stdout.startsWith("action: "));
  assert.deepEqual(python(real, ["--repo", "demo", "--dispatch", "12", "--release"]), missing);
  writeFileSync(join(real.cfg, side), "");
  assert.deepEqual(compared(mine), compared(real));
});
void test("defers without a retro lock when an unsafe sidecar remains", () => {
  const box = sandbox({ [LOCK + "-journal"]: "" }, false);
  try {
    chmodSync(join(box.cfg, LOCK + "-journal"), 0o644);
    const before = tree(box.cfg);
    assert.equal(port(box, RELEASE).status, "defer");
    assert.deepEqual(tree(box.cfg), before);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

for (const [name, relative] of [
  ["the default ledger parent", undefined],
  ["an explicit ledger parent", "ledger.jsonl"],
  ["a missing ledger parent", "missing/ledger.jsonl"],
] as const)
  void test(`defers without a retro lock when ${name} cannot host it`, (t) => {
    if (process.getuid?.() === 0) return t.skip("root can create files in a mode-0500 directory");
    const segments = { "ledger.jsonl": HELD.replace('"c-1"', '"c-2"') };
    const pair = boxes(t, segments);
    const [mine, real] = pair;
    try {
      for (const { cfg } of pair) chmodSync(cfg, 0o500);
      const args = (box: Box): string[] =>
        relative === undefined ? RELEASE : [...RELEASE, "--ledger", join(box.cfg, relative)];
      const before = tree(mine.cfg);
      assert.deepEqual(python(real, args(real)), {
        exitCode: 1,
        stdout: "action: restore access to the retro ledger and rerun retro-check\n",
        stderr: "",
      });
      assert.equal(port(mine, args(mine)).status, "defer");
      assert.deepEqual(tree(mine.cfg), before);
    } finally {
      for (const { cfg } of pair) chmodSync(cfg, 0o700);
    }
  });

void test("defers without a retro lock when the SQLite path is too long", () => {
  const box = sandbox({}, false);
  try {
    const directory = join(box.cfg, "a".repeat(200), "b".repeat(200), "c".repeat(100));
    mkdirSync(directory, { recursive: true });
    const argv = [...RELEASE, "--ledger", join(directory, "ledger.jsonl")];
    assert.equal(port(box, argv).status, "defer");
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

void test("defers when a missing ledger folder name exceeds 255 bytes", () => {
  const [mine, real] = [sandbox({}, false), sandbox({}, false)];
  try {
    const args = (box: Box): string[] => [
      ...RELEASE,
      "--ledger",
      join(box.cfg, "missing", "a".repeat(300), "ledger.jsonl"),
    ];
    const before = tree(mine.cfg);
    assert.deepEqual(python(real, args(real)), {
      exitCode: 1,
      stdout: "action: restore access to the retro ledger and rerun retro-check\n",
      stderr: "",
    });
    assert.deepEqual(port(mine, args(mine)), {
      status: "defer",
      reason: "ledger folder name is too long",
    });
    assert.deepEqual(tree(mine.cfg), before);
  } finally {
    for (const { root } of [mine, real]) rmSync(root, { recursive: true, force: true });
  }
});
