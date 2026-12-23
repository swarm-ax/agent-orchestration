// The gate index lock against Python: both runtimes take `<ledger>.gates.json.lock.sqlite` (or the hashed name
// where SQLite cannot open that path), so a gate pass in one waits for a holder in the other.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { parseInstant } from "../../supervision/text.ts";
import {
  gatesLockPath,
  nodeLocks,
  nodeStateFiles,
  recordGate,
  type Gate,
  type GatePorts,
  type PyObject,
} from "../entry.ts";
import { holdLockDb } from "../shared/lock-db.ts";

const scripts = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "gates-lock-")));
after(() => rmSync(root, { recursive: true, force: true }));
const python = (code: string, ...args: string[]) =>
  spawnSync("python3", ["-I", "-B", "-c", code, scripts, ...args], { encoding: "utf8" });
const PATHS = `import sys
sys.path.insert(0, sys.argv[1])
import orch
for index in sys.argv[2:]:
    print(orch._gate_state_module._gate_lock_path(orch, index))`;
const HOLD = `import sys
sys.path.insert(0, sys.argv[1])
import orch_ledger
with orch_ledger._sqlite_lock(sys.argv[2]):
    print("held", flush=True)
    sys.stdin.read()`;
const WAIT = `import sys
sys.path.insert(0, sys.argv[1])
import orch
orch._ledger._LOCK_DB_TIMEOUT_SECONDS = 0.3
try:
    with orch._gate_state_module._gate_state(orch, sys.argv[2], create=True):
        print("opened")
except OSError as error:
    print("busy", error.errno)`;

void test("the engine and Python name the gate index lock alike, over long names and paths", () => {
  const long = join(
    root,
    "d".repeat(60),
    "d".repeat(60),
    "d".repeat(60),
    "d".repeat(60),
    "d".repeat(60),
    "d".repeat(60),
    "d".repeat(60),
    "d".repeat(60),
    "d".repeat(60),
  );
  mkdirSync(long, { recursive: true });
  symlinkSync(long, join(root, "short"));
  const upper = join(root, `${"L".repeat(100)}${"e".repeat(130)}.gates.json`);
  const lower = join(root, `${"l".repeat(100)}${"E".repeat(130)}.gates.json`);
  const indexes = [
    join(root, "ledger.jsonl.gates.json"),
    join(root, "l".repeat(224), ".gates.json").replace("/.gates", ".gates"),
    join(root, "l".repeat(225), ".gates.json").replace("/.gates", ".gates"),
    upper,
    lower,
    `${join(long, "ledger.jsonl")}.gates.json`,
    `${join(long, "x".repeat(60), "ledger.jsonl")}.gates.json`,
    join(realpathSync(join(root, "short")), "ledger.jsonl.gates.json"),
  ];
  const run = python(PATHS, ...indexes);
  assert.equal(run.status, 0, run.stderr);
  const port = indexes.map(gatesLockPath);
  assert.deepEqual(port, run.stdout.trimEnd().split("\n"));
  // Two spellings of one long ledger name one lock where the filesystem ignores case.
  assert.equal(gatesLockPath(upper), gatesLockPath(lower));
  for (const lock of port) {
    assert.ok(Buffer.byteLength(lock) <= 504, lock);
    mkdirSync(join(lock, ".."), { recursive: true });
    holdLockDb(lock).release();
  }
});

/** A clock that only counts: `sleep` advances `monotonic`, so the 30 s bound passes at once. */
function ports(
  ledger: string,
  sleep: (seconds: number) => void,
  rows: unknown[] = [],
  printed: string[] = [],
): GatePorts {
  let now = 0;
  const clock = {
    monotonic: () => now,
    sleep: (seconds: number) => {
      now += seconds;
      sleep(seconds);
    },
  };
  return {
    files: nodeStateFiles(root),
    locks: nodeLocks(clock),
    clock,
    ledger,
    append: (row) => rows.push(row),
    print: (line) => printed.push(line),
  };
}
const gate = (label: string): Gate => ({
  gate: "land-check",
  label,
  repo: () => "demo",
  now: () => ({
    stamp: "2026-03-01T10:00:00+00:00",
    micros: parseInstant("2026-03-01T10:00:00+00:00")?.micros ?? 0,
  }),
  inputs: () => null,
  retryAfter: null,
  grants: new Map() as PyObject,
});

void test("an engine gate hold waits while Python holds the lock file, then records", async () => {
  const ledger = join(root, "engine-waits", "ledger.jsonl");
  mkdirSync(join(root, "engine-waits"));
  const index = `${realpathSync(join(root, "engine-waits"))}/ledger.jsonl.gates.json`;
  const holder = spawn("python3", ["-I", "-B", "-c", HOLD, scripts, gatesLockPath(index)], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  await new Promise<void>((done) => holder.stdout.once("data", () => done()));
  let slept = 0;
  const closed = new Promise<void>((done) => holder.once("close", () => done()));
  const sleep = (): void => {
    slept += 1;
    if (slept === 2) holder.kill("SIGKILL"); // the event loop is blocked: end the holder synchronously
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
  };
  const rows: unknown[] = [];
  const printed: string[] = [];
  try {
    recordGate(ports(ledger, sleep, rows, printed), gate("#12"), { reason: "review-required" });
  } finally {
    holder.kill("SIGKILL"); // a run that never waited must not leave the holder blocking the test
  }
  await closed;
  assert.ok(slept >= 2, `the hold did not wait for the lock (${slept})`);
  assert.deepEqual(printed, []);
  assert.equal(rows.length, 1, "the hold was not recorded after the wait");
  assert.ok(existsSync(`${index}`), "the gate index was not written after the wait");
});

void test("an engine gate pass gives up after 30 s of a held lock with the telemetry note", async () => {
  const ledger = join(root, "engine-gives-up", "ledger.jsonl");
  mkdirSync(join(root, "engine-gives-up"));
  const index = `${realpathSync(join(root, "engine-gives-up"))}/ledger.jsonl.gates.json`;
  const holder = spawn("python3", ["-I", "-B", "-c", HOLD, scripts, gatesLockPath(index)], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  await new Promise<void>((done) => holder.stdout.once("data", () => done()));
  const closed = new Promise<void>((done) => holder.once("close", () => done()));
  let slept = 0;
  const rows: unknown[] = [];
  const printed: string[] = [];
  try {
    recordGate(
      ports(ledger, () => (slept += 1), rows, printed),
      gate("#13"),
      {
        reason: "review-required",
      },
    );
  } finally {
    holder.kill("SIGKILL");
  }
  await closed;
  assert.ok(slept >= 599 && slept <= 601, `waited ${slept} polls of 50 ms, not 30 s`);
  assert.deepEqual(printed, [
    "note: gate telemetry could not be recorded; restore the local ledger and gate index",
  ]);
  assert.deepEqual(rows, []);
  assert.equal(existsSync(index), false);
});

void test("a Python gate pass waits while the engine holds the lock file", () => {
  const dir = join(root, "python-waits");
  mkdirSync(dir);
  const ledger = join(dir, "ledger.jsonl");
  const handle = holdLockDb(gatesLockPath(`${ledger}.gates.json`));
  try {
    assert.equal(python(WAIT, ledger).stdout, "busy 5\n");
  } finally {
    handle.release();
  }
  assert.equal(python(WAIT, ledger).stdout, "opened\n");
});
