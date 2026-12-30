// Pure TypeScript edge assertions ported from tests/test_gates_lock.py that are not covered by
// gates-lock.process.test.ts: file mode 0600, exact 504/505 byte boundary, no flock spelling in
// engine/src, non-blocking exclusion inside the lock, emptied state keeping the lock file, and
// multi-worker contention losing no entries.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { after } from "node:test";

import { parseInstant } from "../../supervision/text.ts";
import {
  followupsCleared,
  gatesLockPath,
  nodeLocks,
  nodeStateFiles,
  recordGate,
  type Gate,
  type GatePorts,
  type PyObject,
} from "../entry.ts";
import { holdLockDb, tryLockDb } from "../shared/lock-db.ts";

const SUFFIX = ".gates.json.lock.sqlite";
const LIMIT = 504;
const root = realpathSync(mkdtempSync(join(tmpdir(), "gates-lock-edges-")));
after(() => rmSync(root, { recursive: true, force: true }));

function exactDir(prefix: string, targetBytes: number): string {
  let path = prefix;
  while (targetBytes - Buffer.byteLength(path) > 62) {
    path = join(path, "d".repeat(60));
  }
  path = join(path, "e".repeat(targetBytes - Buffer.byteLength(path) - 1));
  mkdirSync(path, { recursive: true });
  assert.equal(Buffer.byteLength(path), targetBytes);
  return path;
}

function hashedName(index: string): string {
  return `gates.${createHash("sha256").update(index).digest("hex")}.lock.sqlite`;
}

function ports(ledger: string, printed: string[] = []): GatePorts {
  let now = 0;
  const clock = {
    monotonic: () => now,
    sleep: (seconds: number) => {
      now += seconds;
    },
  };
  return {
    files: nodeStateFiles(root),
    locks: nodeLocks(clock),
    clock,
    ledger,
    append: () => {},
    print: (line) => printed.push(line),
  };
}

function makeGate(label: string): Gate {
  return {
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
  };
}

function tsFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...tsFiles(full));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) found.push(full);
  }
  return found;
}

void test("the lock is the index path with its suffix and mode 0600", () => {
  const ledger = join(root, "ledger.jsonl");
  const index = `${ledger}.gates.json`;
  const lock = gatesLockPath(index);
  assert.equal(lock, `${ledger}${SUFFIX}`);
  const handle = holdLockDb(lock);
  try {
    assert.equal(statSync(lock).mode & 0o777, 0o600);
  } finally {
    handle.release();
  }
});

void test("a lock path of 504 bytes stays and one of 505 moves to the nearest ancestor", () => {
  for (const [size, beside] of [
    [LIMIT, true],
    [LIMIT + 1, false],
  ] as const) {
    const dir = exactDir(join(root, `b${size}`), size - SUFFIX.length - "/ledger.jsonl".length);
    const ledger = join(dir, "ledger.jsonl");
    const index = `${ledger}.gates.json`;
    const lock = gatesLockPath(index);
    if (beside) assert.equal(lock, `${ledger}${SUFFIX}`);
    else assert.equal(basename(lock), hashedName(index));
    assert.ok(Buffer.byteLength(lock) <= LIMIT);
    holdLockDb(lock).release();
  }
});

void test("no engine source file spells the flock file", () => {
  const srcRoot = join(import.meta.dirname, "../..");
  const forbidden = [
    '.gates.json.lock"',
    ".gates.json.lock'",
    ".gates.json.lock`",
    'index + ".lock"',
    "index + '.lock'",
    "${index}.lock`",
  ];
  for (const file of tsFiles(srcRoot)) {
    const text = readFileSync(file, "utf8");
    for (const needle of forbidden) {
      assert.ok(!text.includes(needle), `${file} contains ${needle}`);
    }
  }
});

void test("a held lock file blocks a second non-blocking holder", () => {
  const dir = join(root, "blocks");
  mkdirSync(dir);
  const lock = gatesLockPath(`${dir}/ledger.jsonl.gates.json`);
  const handle = holdLockDb(lock);
  try {
    assert.equal(tryLockDb(lock), undefined);
  } finally {
    handle.release();
  }
});

void test("an emptied state removes the index and keeps the lock file with mode 0600", () => {
  const dir = join(root, "emptied");
  mkdirSync(dir);
  const ledger = join(dir, "ledger.jsonl");
  const index = `${ledger}.gates.json`;
  const lock = gatesLockPath(index);
  const followup = new Map<string, string>([
    ["ref", `demo/item-${"a".repeat(24)}`],
    ["kind", "followup"],
  ]) as unknown as PyObject;
  const p = ports(ledger);
  recordGate(p, makeGate(`item-${"a".repeat(24)}`), {
    reason: "review-required",
    followups: [followup],
  });
  assert.equal(existsSync(index), true);
  followupsCleared(p, [followup], "2026-03-01T10:01:00+00:00");
  assert.equal(existsSync(index), false);
  assert.equal(existsSync(lock), true);
  assert.equal(statSync(lock).mode & 0o777, 0o600);
});

void test("rewrites under contention lose nothing", async () => {
  const dir = join(root, "contention");
  mkdirSync(dir);
  const ledger = join(dir, "ledger.jsonl");
  const entryUrl = new URL("../entry.ts", import.meta.url).href;
  const workerCode = `
import { nodeLocks, nodeStateFiles, recordGate } from ${JSON.stringify(entryUrl)};
const [ledger, who, countText, rootDir] = process.argv.slice(1);
const count = Number(countText);
const clock = {
  monotonic: () => performance.now() / 1000,
  sleep: (s) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.ceil(s * 1000)); },
};
const ports = {
  files: nodeStateFiles(rootDir),
  locks: nodeLocks(clock),
  clock,
  ledger,
  append: () => {},
  print: () => {},
};
for (let n = 0; n < count; n++) {
  const label = "item-" + who + n.toString(16).padStart(23, "0");
  recordGate(ports, {
    gate: "land-check",
    label,
    repo: () => "demo",
    now: () => ({ stamp: "2026-03-01T10:00:00+00:00", micros: 0 }),
    inputs: () => null,
    retryAfter: null,
    grants: new Map(),
  }, { reason: "review-required" });
}
`;
  const workers = ["a", "b", "c", "d"].map((who) =>
    spawn(process.execPath, ["--input-type=module", "-e", workerCode, ledger, who, "25", root], {
      stdio: "inherit",
    }),
  );
  const codes = await Promise.all(
    workers.map((w) => new Promise<number | null>((resolve) => w.once("close", resolve))),
  );
  assert.deepEqual(codes, [0, 0, 0, 0]);
  const state = JSON.parse(readFileSync(`${ledger}.gates.json`, "utf8")) as Record<string, unknown>;
  assert.equal(Object.keys(state).length, 100);
});
