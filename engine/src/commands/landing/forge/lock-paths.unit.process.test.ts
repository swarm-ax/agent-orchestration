// Autonomous TS unit tests for D-L5-locks (zero Python dependency).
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
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

// Covers all 8 cases from tests/test_gates_lock.py and 5 cases from tests/test_landing_lock_paths.py.
import { PROCESS_HANG_TIMEOUT_MS } from "../../../../tooling/process-timeout.fixture.ts";
import { recordGate, type Gate, type GatePorts } from "../../ledger/gate-state.ts";
import { tryLockDb } from "../../shared/lock-db.ts";
import {
  gatesLockPath,
  nodeLocks,
  nodeStateFiles,
  pySplit,
  queueLockPath,
  targetLockPath,
} from "./entry.ts";

const LIMIT = 504;
const GATES_SUFFIX = ".gates.json.lock.sqlite";

function scratch(t: TestContext, prefix = "lock-paths-unit-"): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function deepDir(base: string, over: number, part = "d".repeat(60)): string {
  let dir = base;
  while (Buffer.byteLength(dir) <= over) dir = join(dir, part);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function exactDir(base: string, length: number): string {
  let dir = base;
  while (length - Buffer.byteLength(dir) > 62) dir = join(dir, "d".repeat(60));
  dir = join(dir, "e".repeat(length - Buffer.byteLength(dir) - 1));
  mkdirSync(dir, { recursive: true });
  return dir;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hashedGatesName(ledger: string): string {
  return `gates.${sha256Hex(`${ledger}.gates.json`)}.lock.sqlite`;
}

function assertLockable(lock: string): void {
  assert.ok(Buffer.byteLength(lock) <= LIMIT, `lock path exceeds ${LIMIT} bytes: ${lock}`);
  const handle = tryLockDb(lock);
  assert.ok(handle !== undefined, `expected to acquire ${lock}`);
  try {
    assert.ok(statSync(lock).isFile());
  } finally {
    handle.release();
  }
}

function makeGatePorts(
  root: string,
  ledger: string,
  opts: {
    sleep?: (seconds: number) => void;
    monotonic?: () => number;
    append?: GatePorts["append"];
  } = {},
): GatePorts {
  let now = 0;
  const monotonic =
    opts.monotonic ??
    (() => {
      now += 0;
      return now;
    });
  const sleep =
    opts.sleep ??
    ((seconds: number) => {
      now += seconds;
    });
  return {
    files: nodeStateFiles(root),
    locks: nodeLocks({ sleep }),
    clock: { monotonic, sleep },
    ledger,
    append: opts.append ?? (() => undefined),
    print: () => undefined,
  };
}

function makeGate(label: string): Gate {
  return {
    gate: "land-check",
    label,
    repo: () => "demo",
    now: () => ({ stamp: "2026-12-29T00:00:00Z", micros: 1 }),
    inputs: () => null,
    retryAfter: null,
    grants: new Map(),
  };
}

function listTsProductionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsProductionFiles(full));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".process.test.ts")
    ) {
      out.push(full);
    }
  }
  return out;
}

// --- GatesLockPaths (tests/test_gates_lock.py) ---

void test("GatesLockPaths: the lock is the index path with its suffix", (t) => {
  const root = scratch(t);
  const ledger = join(root, "ledger.jsonl");
  const lock = gatesLockPath(`${ledger}.gates.json`);
  assert.equal(lock, `${ledger}${GATES_SUFFIX}`);
  const handle = tryLockDb(lock);
  assert.ok(handle !== undefined);
  try {
    assert.equal(statSync(lock).mode & 0o777, 0o600);
  } finally {
    handle.release();
  }
});

void test("GatesLockPaths: a name whose journal passes 255 bytes takes a hashed name beside the ledger", (t) => {
  const root = scratch(t);
  for (const [size, beside] of [
    [224, true],
    [225, false],
  ] as const) {
    const ledger = join(root, "l".repeat(size));
    const lock = gatesLockPath(`${ledger}.gates.json`);
    assert.equal(lock, beside ? `${ledger}${GATES_SUFFIX}` : join(root, hashedGatesName(ledger)));
    assertLockable(lock);
  }
});

void test("GatesLockPaths: a lock path of 504 bytes stays and one of 505 moves to the nearest ancestor", (t) => {
  const root = scratch(t);
  for (const [size, beside] of [
    [LIMIT, true],
    [LIMIT + 1, false],
  ] as const) {
    const directory = exactDir(
      join(root, String(size)),
      size - Buffer.byteLength(GATES_SUFFIX) - Buffer.byteLength("/ledger.jsonl"),
    );
    const ledger = join(directory, "ledger.jsonl");
    const lock = gatesLockPath(`${ledger}.gates.json`);
    if (beside) {
      assert.equal(lock, `${ledger}${GATES_SUFFIX}`);
    } else {
      assert.equal(basename(lock), hashedGatesName(ledger));
    }
    assertLockable(lock);
  }
});

function hasSuffixWithoutSqlite(text: string, token: string): boolean {
  for (let idx = text.indexOf(token); idx !== -1; idx = text.indexOf(token, idx + token.length)) {
    if (!text.startsWith(".sqlite", idx + token.length)) return true;
  }
  return false;
}

function matchesHardcodedFlockFile(text: string): boolean {
  return (
    hasSuffixWithoutSqlite(text, ".gates.json.lock") ||
    hasSuffixWithoutSqlite(text, 'index + ".lock') ||
    hasSuffixWithoutSqlite(text, "index + '.lock") ||
    hasSuffixWithoutSqlite(text, "index + `.lock") ||
    hasSuffixWithoutSqlite(text, "${index}.lock")
  );
}

void test("GatesLockPaths: no production TypeScript site spells the flock file", () => {
  // Sanity-check the matcher against positive and negative samples.
  for (const bad of [
    'const p = ".gates.json.lock";',
    "const p = '.gates.json.lock';",
    "const p = `${ledger}.gates.json.lock`;",
    'const p = index + ".lock";',
    "const p = index + '.lock';",
    "const p = `${index}.lock`;",
  ]) {
    assert.equal(matchesHardcodedFlockFile(bad), true, `expected matcher to catch: ${bad}`);
  }
  for (const good of [
    'const p = ".gates.json.lock.sqlite";',
    "const p = `${ledger}.gates.json.lock.sqlite`;",
    'const p = index + ".lock.sqlite";',
    "const p = `${index}.lock.sqlite`;",
  ]) {
    assert.equal(matchesHardcodedFlockFile(good), false, `unexpected match on: ${good}`);
  }

  const srcRoot = new URL("../../../", import.meta.url).pathname;
  for (const file of listTsProductionFiles(srcRoot)) {
    const text = readFileSync(file, "utf8");
    assert.equal(
      matchesHardcodedFlockFile(text),
      false,
      `hardcoded flock file spelling in ${file}`,
    );
  }
});

// --- GatesLockExcludes (tests/test_gates_lock.py) ---

void test("GatesLockExcludes: a gate pass waits while another process holds the lock file", async (t) => {
  const { closeAndWait } = await import("../../../../tooling/test-child.ts");
  const root = scratch(t);
  const ledger = join(root, "ledger.jsonl");
  const lock = `${ledger}${GATES_SUFFIX}`;
  const lockDbUrl = new URL("../../shared/lock-db.ts", import.meta.url).href;
  const holderScript = `
    import readline from "node:readline";
    import { holdLockDb } from ${JSON.stringify(lockDbUrl)};
    const handle = holdLockDb(process.argv[1]);
    process.stdout.write("held\\n");
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("close", () => { handle.release(); process.exit(0); });
  `;
  const holder = spawn(process.execPath, ["--input-type=module", "-e", holderScript, lock], {
    stdio: ["pipe", "pipe", "pipe"],
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  let closed = false;
  const releaseHolder = async () => {
    if (closed) return;
    closed = true;
    await closeAndWait(holder);
  };
  t.after(releaseHolder);

  const line = await new Promise<string>((resolve, reject) => {
    holder.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8")));
    holder.once("error", reject);
    holder.once("exit", (code) => reject(new Error(`holder exited early with code ${code}`)));
  });
  assert.equal(line, "held\n");

  // While the other process holds the lock, recordGate's bounded lock wait expires and prints the warning.
  const warnings: string[] = [];
  let fakeNow = 0;
  const ports: GatePorts = {
    files: nodeStateFiles(root),
    locks: nodeLocks({
      sleep: (seconds) => {
        fakeNow += seconds;
      },
    }),
    clock: {
      monotonic: () => fakeNow,
      sleep: (seconds) => {
        fakeNow += seconds;
      },
    },
    ledger,
    append: () => undefined,
    print: (msg) => warnings.push(msg),
  };
  recordGate(ports, makeGate(`item-${"a".repeat(24)}`), { reason: "review-required" });
  assert.ok(warnings.length >= 1, "expected lock contention warning while holder owns lock");
  assert.equal(existsSync(`${ledger}.gates.json`), false);

  await releaseHolder();

  // After the holder releases, recording succeeds cleanly.
  const afterWarnings: string[] = [];
  const afterPorts = makeGatePorts(root, ledger);
  afterPorts.print = (msg) => afterWarnings.push(msg);
  recordGate(afterPorts, makeGate(`item-${"a".repeat(24)}`), { reason: "review-required" });
  assert.deepEqual(afterWarnings, []);
  assert.equal(existsSync(`${ledger}.gates.json`), true);
});

void test("GatesLockExcludes: a held lock file blocks a second holder inside the state", (t) => {
  const root = scratch(t);
  const ledger = join(root, "ledger.jsonl");
  const lock = `${ledger}${GATES_SUFFIX}`;
  let observed = false;
  const ports = makeGatePorts(root, ledger, {
    append: () => {
      observed = true;
      const second = tryLockDb(lock);
      assert.equal(second, undefined, "expected lock file to stay held while inside recordGate");
    },
  });
  recordGate(ports, makeGate(`item-${"a".repeat(24)}`), { reason: "review-required" });
  assert.equal(observed, true);
});

void test("GatesLockExcludes: an emptied state removes the index and keeps the lock file", (t) => {
  const root = scratch(t);
  const ledger = join(root, "ledger.jsonl");
  const index = `${ledger}.gates.json`;
  const lock = `${ledger}${GATES_SUFFIX}`;
  const label = `item-${"a".repeat(24)}`;
  const ports = makeGatePorts(root, ledger);

  recordGate(ports, makeGate(label), { reason: "review-required" });
  assert.equal(existsSync(index), true);

  recordGate(ports, makeGate(label), null);
  assert.equal(existsSync(index), false);
  assert.equal(existsSync(lock), true);
  assert.equal(statSync(lock).mode & 0o777, 0o600);
});

void test("GatesLockExcludes: rewrites under contention lose nothing", async (t) => {
  const { waitForClose } = await import("../../../../tooling/test-child.ts");
  const root = scratch(t);
  const ledger = join(root, "ledger.jsonl");
  const gateStateUrl = new URL("../../ledger/gate-state.ts", import.meta.url).href;
  const forgeUrl = new URL("./entry.ts", import.meta.url).href;
  const workerScript = `
    import { recordGate } from ${JSON.stringify(gateStateUrl)};
    import { nodeLocks, nodeStateFiles } from ${JSON.stringify(forgeUrl)};
    const [root, ledger, who, rawCount] = process.argv.slice(1);
    const count = Number(rawCount);
    const sleep = (seconds) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.round(seconds * 1000)));
    };
    const ports = {
      files: nodeStateFiles(root),
      locks: nodeLocks({ sleep }),
      clock: { monotonic: () => performance.now() / 1000, sleep },
      ledger,
      append: () => undefined,
      print: (line) => { throw new Error("unexpected warning: " + line); },
    };
    for (let n = 0; n < count; n++) {
      const label = "item-" + who + n.toString(16).padStart(23, "0");
      recordGate(ports, {
        gate: "land-check",
        label,
        repo: () => "demo",
        now: () => ({ stamp: "2026-12-29T00:00:00Z", micros: 1 }),
        inputs: () => null,
        retryAfter: null,
        grants: new Map(),
      }, { reason: "review-required" });
    }
  `;
  const workers = ["a", "b", "c", "d"].map((who) =>
    spawn(process.execPath, ["--input-type=module", "-e", workerScript, root, ledger, who, "25"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: PROCESS_HANG_TIMEOUT_MS,
    }),
  );
  const exits = await Promise.all(
    workers.map(async (worker) => {
      let stderr = "";
      worker.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const { code } = await waitForClose(worker);
      return { code, stderr };
    }),
  );
  for (const exit of exits) {
    assert.equal(exit.code, 0, exit.stderr);
  }
  const state = JSON.parse(readFileSync(`${ledger}.gates.json`, "utf8")) as Record<string, unknown>;
  assert.equal(Object.keys(state).length, 100);
});

// --- LandingLockPaths (tests/test_landing_lock_paths.py) ---

void test("LandingLockPaths: a queue lock is named by its attempt and stays beside a short receipt", (t) => {
  const root = scratch(t);
  const attempt = join(root, `${"r".repeat(175)}.queue-${"0".repeat(64)}`);
  const lock = queueLockPath(attempt);
  assert.equal(lock, join(root, `land-queue.${sha256Hex(attempt)}.lock.sqlite`));
  assertLockable(lock);
});

void test("LandingLockPaths: a lock path of 504 bytes stays and one of 505 moves up", (t) => {
  const root = scratch(t);
  const nameLen = Buffer.byteLength(pySplit(queueLockPath(join(root, "r")))[1]);
  for (const [size, beside] of [
    [LIMIT, true],
    [LIMIT + 1, false],
  ] as const) {
    const directory = exactDir(join(root, String(size)), size - 1 - nameLen);
    const lock = queueLockPath(join(directory, `r.json.queue-${"0".repeat(64)}`));
    assert.equal(dirname(lock) === directory, beside, lock);
    assertLockable(lock);
  }
});

void test("LandingLockPaths: long paths take the nearest ancestor that fits and never collide there", (t) => {
  const root = scratch(t);
  const shared = deepDir(root, LIMIT - 61 - 88);
  const first = join(shared, "a".repeat(60), "a".repeat(60));
  const second = join(shared, "b".repeat(60), "b".repeat(60));
  mkdirSync(first, { recursive: true });
  mkdirSync(second, { recursive: true });
  const attempts = [first, second].map((dir) => join(dir, `receipt.json.queue-${"0".repeat(64)}`));
  const locks = attempts.map((attempt) => queueLockPath(attempt));
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i] ?? "";
    const lock = locks[i] ?? "";
    const dir = dirname(lock);
    assert.ok(attempt.startsWith(`${dir}/`), lock);
    const child = attempt.slice(0, attempt.indexOf("/", dir.length + 1));
    assert.ok(Buffer.byteLength(join(child, basename(lock))) > LIMIT, lock);
    assertLockable(lock);
  }
  assert.deepEqual(
    locks.map((lock) => dirname(lock)),
    [shared, shared],
  );
  const target = targetLockPath(
    nodeStateFiles(root),
    join(shared, "ledger.jsonl"),
    "forge.example/team/example#7",
  );
  assert.equal(new Set([...locks, target]).size, 3);
});

void test("LandingLockPaths: a long ledger directory keeps its target lock within the limit", (t) => {
  const root = scratch(t);
  const ledger = join(deepDir(root, LIMIT - 60), "ledger.jsonl");
  const lock = targetLockPath(nodeStateFiles(root), ledger, "forge.example/team/example#7");
  assert.ok(ledger.startsWith(`${dirname(lock)}/`), lock);
  assert.notEqual(dirname(lock), dirname(ledger));
  assertLockable(lock);
});

void test("LandingLockPaths: the limit counts the real path that SQLite opens", (t) => {
  const root = scratch(t);
  const longDir = deepDir(root, 520);
  const link = join(root, "short");
  symlinkSync(longDir, link);
  const lock = targetLockPath(
    nodeStateFiles(root),
    join(link, "ledger.jsonl"),
    "forge.example/team/example#7",
  );
  assert.ok(lock.startsWith(`${root}/`) && !lock.startsWith(`${link}/`), lock);
  assertLockable(lock);
});
