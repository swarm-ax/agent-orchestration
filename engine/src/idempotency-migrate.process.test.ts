import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import { sqliteReceipts } from "./idempotency-sqlite.ts";
import { fileFlock } from "./idempotency-store.ts";
import { tree } from "./slice-router/host-shape/tree.ts";

const sandbox = mkdtempSync("/var/tmp/ao-idemp-mig-proc-");
chmodSync(sandbox, 0o700);
after(() => rmSync(sandbox, { recursive: true, force: true }));

const cli = join(import.meta.dirname, "cli.ts");
const bridge = join(import.meta.dirname, "..", "bridge.py");
const keyHash = (key: string) => createHash("sha256").update(key).digest("hex");

let count = 0;
function makeHost() {
  count += 1;
  const home = join(sandbox, `host-${count}`);
  const state = join(home, ".config", "agent-orchestration");
  const repo = join(home, "repo");
  mkdirSync(state, { mode: 0o700, recursive: true });
  mkdirSync(repo, { mode: 0o700, recursive: true });
  const assets = join(state, "assets.yaml");
  const ledger = join(state, "ledger.jsonl");
  const root = join(state, ".idempotency");
  writeFileSync(
    assets,
    "schema_version: 2\npreferences:\n  runtime:\n    engine: ts\nproviders: {}\n",
    { mode: 0o600 },
  );
  const baseEnv: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_ENGINE: "ts",
    AO_NO_DAEMON: "1",
    AO_HOST_ID: "test-host-id",
  };
  const friction = (key: string, note = "one line") => [
    "log",
    "--event",
    "friction",
    "--ref",
    "item-7",
    "--note",
    note,
    "--repo",
    "orchard",
    "--idempotency-key",
    key,
  ];
  const runCli = (args: string[], extra: Record<string, string | undefined> = {}) => {
    const env = { ...baseEnv };
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const res = spawnSync(process.execPath, [cli, ...args], {
      cwd: repo,
      env,
      encoding: "utf8",
      timeout: 30_000,
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  };
  const runPy = (args: string[], extra: Record<string, string> = {}) => {
    const res = spawnSync("python3", ["-IB", bridge, "--cli", ...args], {
      cwd: repo,
      env: { ...baseEnv, AO_ENGINE: "python", ...extra },
      encoding: "utf8",
      timeout: 30_000,
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  };
  const ledgerRows = () =>
    existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean).length : 0;
  const rowsInDb = () => {
    const db = new DatabaseSync(root, { readOnly: true });
    try {
      return db
        .prepare("SELECT name, body, finished, written_ms FROM receipts ORDER BY name")
        .all() as { name: string; body: string; finished: number; written_ms: number }[];
    } finally {
      db.close();
    }
  };
  return { home, state, repo, assets, ledger, root, friction, runCli, runPy, ledgerRows, rowsInDb };
}

async function holdFlock(lockFile: string): Promise<() => Promise<void>> {
  const child = spawn("/usr/bin/flock", ["-x", lockFile, "/bin/sh", "-c", "echo held; exec cat"], {
    env: {},
    stdio: ["pipe", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("error", reject);
    child.once("close", (code) => reject(new Error(`flock exited ${code}`)));
  });
  return async () => {
    child.stdin.end();
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
  };
}

void test("production CLI uses AO_IDEMPOTENCY_BACKEND=sqlite without a test hook and auto-reuses recognized store", () => {
  const h = makeHost();
  const first = h.runCli(h.friction("k1"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(statSync(h.root).isFile(), true);
  assert.equal(h.ledgerRows(), 1);

  const replayDefault = h.runCli(h.friction("k1"));
  assert.deepEqual(replayDefault, first);
  assert.equal(h.ledgerRows(), 1);

  const freshDefault = h.runCli(h.friction("k2"));
  assert.equal(freshDefault.status, 0, freshDefault.stdout + freshDefault.stderr);
  assert.equal(h.ledgerRows(), 2);

  const pyRefused = h.runPy(h.friction("k3"));
  assert.notEqual(pyRefused.status, 0);
  const flockRefused = h.runCli(h.friction("k3"), { AO_IDEMPOTENCY_BACKEND: "file-flock" });
  assert.deepEqual(flockRefused, pyRefused);
  assert.equal(h.ledgerRows(), 2);
});

void test("unrecognised regular file is refused untouched with AO_IDEMPOTENCY_BACKEND unset or sqlite", () => {
  const h = makeHost();
  writeFileSync(h.root, "foreign user file\n", { mode: 0o600 });
  const before = readFileSync(h.root, "utf8");
  const unsetRefused = h.runCli(h.friction("k1"));
  assert.equal(unsetRefused.status, 1);
  assert.ok(unsetRefused.stdout.includes("restore access"), unsetRefused.stdout);
  const sqliteRefused = h.runCli(h.friction("k1"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
  assert.equal(sqliteRefused.status, 1);
  assert.ok(sqliteRefused.stdout.includes(`inspect ${h.root}`), sqliteRefused.stdout);
  assert.equal(readFileSync(h.root, "utf8"), before);
  assert.equal(h.ledgerRows(), 0);
});

void test("migrates empty and metadata-only legacy directories to SQLite", () => {
  for (const withMeta of [false, true]) {
    const h = makeHost();
    mkdirSync(h.root, { mode: 0o700 });
    if (withMeta) {
      writeFileSync(join(h.root, ".sweep"), "", { mode: 0o600 });
      writeFileSync(join(h.root, ".sweep.lock"), "", { mode: 0o600 });
      writeFileSync(join(h.root, "lock-abc"), "", { mode: 0o600 });
    }
    const first = h.runCli(h.friction("k1"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(statSync(h.root).isFile(), true);
    assert.equal(existsSync(`${h.root}.migrating`), false);
    assert.equal(existsSync(`${h.root}.sqlite.staging`), false);
    assert.deepEqual(h.runCli(h.friction("k1"), { AO_IDEMPOTENCY_BACKEND: "sqlite" }), first);
    assert.equal(h.ledgerRows(), 1);
  }
});

void test("migrates populated Python directory preserving valid receipts, deadlines, pending and expiring old finished ones", () => {
  const h = makeHost();
  const valid = h.runPy(h.friction("valid-key", "valid note"));
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  const expired = h.runPy(h.friction("expired-key", "expired note"));
  assert.equal(expired.status, 0, expired.stdout + expired.stderr);

  const validFile = join(h.root, `${keyHash("valid-key")}.json`);
  const expiredFile = join(h.root, `${keyHash("expired-key")}.json`);
  const pendingFile = join(h.root, `${keyHash("pending-key")}.json`);
  const recentSec = Math.floor(statSync(validFile).mtimeMs / 1000) - 86_400;
  const oldSec = 1000;
  utimesSync(validFile, recentSec, recentSec);
  utimesSync(expiredFile, oldSec, oldSec);
  const parsedValid = JSON.parse(readFileSync(validFile, "utf8")) as { fingerprint: string };
  const pendingBody = JSON.stringify({
    fingerprint: parsedValid.fingerprint,
    ledger: h.ledger,
  });
  writeFileSync(pendingFile, pendingBody, { mode: 0o600 });
  utimesSync(pendingFile, oldSec, oldSec);

  const replayValid = h.runCli(h.friction("valid-key", "valid note"), {
    AO_IDEMPOTENCY_BACKEND: "sqlite",
  });
  assert.deepEqual(replayValid, valid);
  assert.equal(statSync(h.root).isFile(), true);
  assert.equal(existsSync(`${h.root}.migrating`), false);
  assert.equal(h.ledgerRows(), 2);

  const rows = h.rowsInDb();
  const validRow = rows.find((r) => r.name === keyHash("valid-key"));
  const pendingRow = rows.find((r) => r.name === keyHash("pending-key"));
  const expiredRow = rows.find((r) => r.name === keyHash("expired-key"));
  assert.ok(validRow !== undefined);
  assert.equal(validRow.finished, 1);
  assert.equal(validRow.written_ms, recentSec * 1000);
  assert.ok(pendingRow !== undefined);
  assert.equal(pendingRow.finished, 0);
  assert.equal(pendingRow.written_ms, oldSec * 1000);
  assert.equal(expiredRow, undefined);

  const pendingRetry = h.runCli(h.friction("pending-key", "valid note"), {
    AO_IDEMPOTENCY_BACKEND: "sqlite",
  });
  assert.equal(pendingRetry.status, 1);
  assert.ok(pendingRetry.stdout.startsWith("action: inspect the interrupted"), pendingRetry.stdout);

  const expiredRerun = h.runCli(h.friction("expired-key", "expired note"), {
    AO_IDEMPOTENCY_BACKEND: "sqlite",
  });
  assert.equal(expiredRerun.status, 0, expiredRerun.stdout + expiredRerun.stderr);
  assert.equal(h.ledgerRows(), 3);
});

void test("migrated store preserves durability: on replay and fresh writes", () => {
  const h = makeHost();
  writeFileSync(
    h.assets,
    "schema_version: 2\npreferences:\n  runtime:\n    engine: ts\n  daemon:\n    durability: on\nproviders: {}\n",
    { mode: 0o600 },
  );
  const first = h.runPy(h.friction("dur-key"));
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const replay = h.runCli(h.friction("dur-key"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
  assert.deepEqual(replay, first);
  assert.equal(statSync(h.root).isFile(), true);
  assert.equal(h.ledgerRows(), 1);
  const second = h.runCli(h.friction("dur-key-2"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(h.ledgerRows(), 2);
});

void test("old writer holding flock excludes migration and leaves legacy directory intact until released", async () => {
  const h = makeHost();
  assert.equal(h.runPy(h.friction("existing")).status, 0);
  for (const lockName of [".sweep.lock", `lock-${keyHash("existing").slice(0, 3)}`]) {
    const lockPath = join(h.root, lockName);
    if (!existsSync(lockPath)) writeFileSync(lockPath, "", { mode: 0o600 });
    const release = await holdFlock(lockPath);
    try {
      const before = tree(h.root);
      const busy = h.runCli(h.friction("new-key"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
      assert.equal(busy.status, 1);
      assert.ok(busy.stdout.includes("wait for active"), busy.stdout);
      assert.equal(statSync(h.root).isDirectory(), true);
      assert.equal(existsSync(`${h.root}.migrating`), false);
      assert.deepEqual(tree(h.root), before);
      assert.equal(h.ledgerRows(), 1);
    } finally {
      await release();
    }
  }
  const afterRelease = h.runCli(h.friction("new-key"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
  assert.equal(afterRelease.status, 0, afterRelease.stdout + afterRelease.stderr);
  assert.equal(statSync(h.root).isFile(), true);
  assert.equal(h.ledgerRows(), 2);
});

void test("damaged legacy directory stops migration untouched", () => {
  const cases: readonly [string, (root: string) => void][] = [
    ["corrupt receipt", (root) => writeFileSync(join(root, `${keyHash("bad")}.json`), "{")],
    ["unexpected temp file", (root) => writeFileSync(join(root, ".orch-tmp"), "x")],
    [
      "symlink root",
      (root) => {
        const moved = `${root}.elsewhere`;
        renameSync(root, moved);
        symlinkSync(moved, root);
      },
    ],
  ];
  for (const [label, corrupt] of cases) {
    const h = makeHost();
    assert.equal(h.runPy(h.friction("seed")).status, 0, label);
    corrupt(h.root);
    const before = tree(h.state);
    const refused = h.runCli(h.friction("fresh"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
    assert.equal(refused.status, 1, label);
    assert.ok(refused.stdout.includes(`inspect ${h.root}`), `${label}: ${refused.stdout}`);
    assert.deepEqual(tree(h.state), before, label);
    assert.equal(h.ledgerRows(), 1, label);
  }
});

void test("deferred fresh call leaves legacy directory unmigrated", () => {
  const h = makeHost();
  assert.equal(h.runPy(h.friction("seed")).status, 0);
  const before = tree(h.root);
  const refused = h.runCli(h.friction("url-key", "https://example.invalid/x"), {
    AO_IDEMPOTENCY_BACKEND: "sqlite",
  });
  assert.equal(refused.status, 1);
  assert.ok(refused.stdout.startsWith("action: run this command without"), refused.stdout);
  assert.equal(statSync(h.root).isDirectory(), true);
  assert.deepEqual(tree(h.root), before);
  assert.equal(h.ledgerRows(), 1);
});

void test("crash recovery completes C1, C2, C3, C4, C5 and stops on ambiguous C1b and C4b", () => {
  for (const crash of ["C1", "C2", "C3", "C4", "C5"] as const) {
    const h = makeHost();
    const first = h.runPy(h.friction("seed-key"));
    assert.equal(first.status, 0, crash);
    const migrating = `${h.root}.migrating`;
    renameSync(h.root, migrating);
    if (crash === "C2" || crash === "C3") {
      writeFileSync(h.root, "", { mode: 0o600 });
    }
    if (crash === "C3") {
      writeFileSync(`${h.root}.sqlite.staging`, "half-written", { mode: 0o600 });
    }
    if (crash === "C4" || crash === "C5") {
      const receiptFile = join(migrating, `${keyHash("seed-key")}.json`);
      const body = readFileSync(receiptFile, "utf8");
      const mtime = Math.floor(statSync(receiptFile).mtimeMs);
      const db = new DatabaseSync(h.root);
      db.exec(
        "CREATE TABLE receipts (\n    name TEXT PRIMARY KEY,\n    body TEXT NOT NULL,\n    finished INTEGER NOT NULL CHECK (finished IN (0, 1)),\n    written_ms INTEGER NOT NULL\n  ) STRICT; PRAGMA user_version=1;",
      );
      db.prepare("INSERT INTO receipts VALUES (?, ?, 1, ?)").run(keyHash("seed-key"), body, mtime);
      db.close();
      chmodSync(h.root, 0o600);
      if (crash === "C5") {
        for (const name of readdirSync(migrating)) {
          if (name.startsWith("lock-") || name === ".sweep") rmSync(join(migrating, name));
        }
      }
    }

    if (crash === "C1") {
      const flockBlocked = fileFlock(
        h.root,
        "other",
        7,
        { fingerprint: "f", ledger: h.ledger },
        () => ({ result: { status: 0, stdout: "ran", stderr: "" }, streams: [], files: [] }),
      );
      assert.ok(flockBlocked !== undefined && "code" in flockBlocked, "fileFlock must refuse C1");
      assert.equal(existsSync(h.root), false);
    }

    const recovered = h.runCli(
      h.friction("seed-key"),
      crash === "C1" ? {} : { AO_IDEMPOTENCY_BACKEND: "sqlite" },
    );
    assert.deepEqual(recovered, first, crash);
    assert.equal(statSync(h.root).isFile(), true, crash);
    assert.equal(existsSync(migrating), false, crash);
    assert.equal(existsSync(`${h.root}.sqlite.staging`), false, crash);
    assert.equal(h.ledgerRows(), 1, crash);
  }

  const c1b = makeHost();
  assert.equal(c1b.runPy(c1b.friction("seed-key")).status, 0);
  renameSync(c1b.root, `${c1b.root}.migrating`);
  mkdirSync(c1b.root, { mode: 0o700 });
  const c1bRefused = c1b.runCli(c1b.friction("seed-key"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
  assert.equal(c1bRefused.status, 1);
  assert.equal(existsSync(`${c1b.root}.migrating`), true);
  assert.equal(statSync(c1b.root).isDirectory(), true);

  const c4b = makeHost();
  assert.equal(c4b.runPy(c4b.friction("seed-key")).status, 0);
  renameSync(c4b.root, `${c4b.root}.migrating`);
  const seedDb = new DatabaseSync(c4b.root);
  seedDb.exec(
    "CREATE TABLE receipts (\n    name TEXT PRIMARY KEY,\n    body TEXT NOT NULL,\n    finished INTEGER NOT NULL CHECK (finished IN (0, 1)),\n    written_ms INTEGER NOT NULL\n  ) STRICT; PRAGMA user_version=1;",
  );
  seedDb.close();
  chmodSync(c4b.root, 0o600);
  const c4bRefused = c4b.runCli(c4b.friction("seed-key"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
  assert.equal(c4bRefused.status, 1);
  assert.equal(existsSync(`${c4b.root}.migrating`), true);
});

void test("absent parent directory is created when initializing common SQLite store", () => {
  const dir = join(sandbox, "missing-parent", "nested");
  const root = join(dir, ".idempotency");
  const ledger = join(dir, "ledger.jsonl");
  let runs = 0;
  const out = sqliteReceipts(root, "k-parent", 7, { fingerprint: "fp", ledger }, () => {
    runs += 1;
    return { result: { status: 0, stdout: "ok\n", stderr: "" }, streams: [], files: [] };
  });
  assert.deepEqual(out, { result: { status: 0, stdout: "ok\n", stderr: "" } });
  assert.equal(runs, 1);
  assert.equal(statSync(root).isFile(), true);
});

void test("production RPC worker migrates a Python directory with AO_IDEMPOTENCY_BACKEND=sqlite without hooks", () => {
  const h = makeHost();
  const first = h.runPy(h.friction("rpc-key"));
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const env = {
    HOME: h.home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    AGENT_ORCHESTRATION_ASSETS: h.assets,
    AO_ENGINE: "ts",
    AO_NO_DAEMON: "1",
    AO_HOST_ID: "test-host-id",
    AO_IDEMPOTENCY_BACKEND: "sqlite",
  };
  const frame =
    JSON.stringify({ env, cwd: h.repo, umask: 0o077 }) +
    "\t" +
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "log", argv: h.friction("rpc-key").slice(1) },
    }) +
    "\n";
  const res = spawnSync(process.execPath, [cli, "--rpc-worker"], {
    cwd: h.repo,
    env,
    input: frame,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(res.status, 0, res.stderr);
  const reply = JSON.parse(res.stdout.trim()) as {
    result?: { status: number; stdout: string; stderr: string };
  };
  assert.deepEqual(reply.result, { status: 0, stdout: first.stdout, stderr: first.stderr });
  assert.equal(statSync(h.root).isFile(), true);
  assert.equal(h.ledgerRows(), 1);
});

void test("concurrent Python and SQLite on a populated legacy directory never duplicate effects", async () => {
  const h = makeHost();
  assert.equal(h.runPy(h.friction("seed")).status, 0);
  const runAsync = (cmd: string, args: string[], env: Record<string, string>) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(cmd, args, { cwd: h.repo, env, timeout: 30_000 });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    });
  const sharedEnv = {
    HOME: h.home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    AGENT_ORCHESTRATION_ASSETS: h.assets,
    AO_NO_DAEMON: "1",
    AO_HOST_ID: "test-host-id",
  };
  const [pyRes, sqRes] = await Promise.all([
    runAsync("python3", ["-IB", bridge, "--cli", ...h.friction("race-key")], {
      ...sharedEnv,
      AO_ENGINE: "python",
    }),
    runAsync(process.execPath, [cli, ...h.friction("race-key")], {
      ...sharedEnv,
      AO_ENGINE: "ts",
      AO_IDEMPOTENCY_BACKEND: "sqlite",
    }),
  ]);
  assert.equal(h.ledgerRows(), 2, `py=${JSON.stringify(pyRes)} sq=${JSON.stringify(sqRes)}`);
  assert.equal(existsSync(`${h.root}.migrating`), false);
});

void test("post-move lock race rolls back barrier and restores legacy directory", async () => {
  const h = makeHost();
  assert.equal(h.runPy(h.friction("seed")).status, 0);
  const lockName = `lock-${keyHash("seed").slice(0, 3)}`;
  const migrating = `${h.root}.migrating`;
  const realRename = fs.renameSync;
  let holder: ReturnType<typeof spawn> | undefined;
  fs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    realRename(from, to);
    if (String(from) === h.root && String(to) === migrating) {
      const target = join(migrating, lockName);
      holder = spawn("/usr/bin/flock", ["-x", target, "/bin/sh", "-c", "exec cat"], {
        env: {},
        stdio: ["pipe", "ignore", "ignore"],
      });
      const end = Date.now() + 5000;
      while (Date.now() < end) {
        const probe = spawnSync("/usr/bin/flock", ["-x", "-n", target, "/bin/sh", "-c", ""], {
          env: {},
          stdio: "ignore",
        });
        if (probe.status === 1) break;
      }
    }
  };
  try {
    const out = sqliteReceipts(
      h.root,
      "after-race",
      7,
      { fingerprint: "fp", ledger: h.ledger },
      () => ({ result: { status: 0, stdout: "ran\n", stderr: "" }, streams: [], files: [] }),
    );
    assert.ok(out !== undefined && "code" in out, JSON.stringify(out));
    assert.ok(out.message.includes("wait for active"), out.message);
    assert.equal(statSync(h.root).isDirectory(), true);
    assert.equal(existsSync(migrating), false);
  } finally {
    fs.renameSync = realRename;
    if (holder !== undefined) {
      holder.stdin?.end();
      await new Promise<void>((resolve) => holder?.once("close", () => resolve()));
    }
  }
});
