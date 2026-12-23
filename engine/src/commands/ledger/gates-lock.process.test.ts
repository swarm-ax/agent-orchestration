// The gate index lock against Python: both runtimes take `<ledger>.gates.json.lock.sqlite` (or the hashed name
// where SQLite cannot open that path), so a gate pass in one waits for a holder in the other.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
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
  const indexes = [
    join(root, "ledger.jsonl.gates.json"),
    join(root, "l".repeat(224), ".gates.json").replace("/.gates", ".gates"),
    join(root, "l".repeat(225), ".gates.json").replace("/.gates", ".gates"),
    `${join(long, "ledger.jsonl")}.gates.json`,
    `${join(long, "x".repeat(60), "ledger.jsonl")}.gates.json`,
    join(realpathSync(join(root, "short")), "ledger.jsonl.gates.json"),
  ];
  const run = python(PATHS, ...indexes);
  assert.equal(run.status, 0, run.stderr);
  const port = indexes.map(gatesLockPath);
  assert.deepEqual(port, run.stdout.trimEnd().split("\n"));
  for (const lock of port) {
    assert.ok(Buffer.byteLength(lock) <= 504, lock);
    mkdirSync(join(lock, ".."), { recursive: true });
    holdLockDb(lock).release();
  }
});

function ports(ledger: string, sleep: (seconds: number) => void): GatePorts {
  return {
    files: nodeStateFiles(root),
    locks: nodeLocks({ sleep }),
    ledger,
    append: () => {},
    print: () => {},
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
  recordGate(ports(ledger, sleep), gate("#12"), { reason: "review-required" });
  await closed;
  assert.ok(slept >= 2, `the hold did not wait for the lock (${slept})`);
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
