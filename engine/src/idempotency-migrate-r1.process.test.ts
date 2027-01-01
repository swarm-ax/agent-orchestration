import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import { RECEIPTS_TABLE } from "./idempotency-migrate.ts";
import { sqliteReceipts } from "./idempotency-sqlite.ts";

const sandbox = mkdtempSync("/var/tmp/ao-idemp-r1-");
chmodSync(sandbox, 0o700);
after(() => rmSync(sandbox, { recursive: true, force: true }));

const cli = join(import.meta.dirname, "cli.ts");
const bridge = join(import.meta.dirname, "..", "bridge.py");

let seq = 0;
function makeHost() {
  seq += 1;
  const home = join(sandbox, `host-${seq}`);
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
    AO_HOST_ID: "r1-host-id",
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
  const runCliAsync = (args: string[], extra: Record<string, string | undefined> = {}) => {
    const env = { ...baseEnv };
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    return new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(process.execPath, [cli, ...args], {
          cwd: repo,
          env,
          timeout: 30_000,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
        child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
        child.once("error", reject);
        child.once("close", (status) => resolve({ status, stdout, stderr }));
      },
    );
  };
  const runPy = (args: string[]) => {
    const res = spawnSync("python3", ["-IB", bridge, "--cli", ...args], {
      cwd: repo,
      env: { ...baseEnv, AO_ENGINE: "python" },
      encoding: "utf8",
      timeout: 30_000,
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  };
  const ledgerRows = () =>
    existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean).length : 0;
  return {
    home,
    state,
    repo,
    assets,
    ledger,
    root,
    friction,
    runCli,
    runCliAsync,
    runPy,
    ledgerRows,
  };
}

function writeHotJournal(
  target: string,
  setup: (db: DatabaseSync) => void,
  tx: (db: DatabaseSync) => void,
): void {
  const src = `${target}.src`;
  const db = new DatabaseSync(src);
  try {
    db.exec("PRAGMA cache_size=1;");
    setup(db);
    db.exec("BEGIN IMMEDIATE;");
    tx(db);
    copyFileSync(src, target);
    copyFileSync(`${src}-journal`, `${target}-journal`);
  } finally {
    db.close();
  }
  rmSync(src, { force: true });
  rmSync(`${src}-journal`, { force: true });
  chmodSync(target, 0o600);
  chmodSync(`${target}-journal`, 0o600);
  assert.ok(statSync(`${target}-journal`).size > 0);
}

void test("F1: legacy directory with hot -journal or stale -wal stops migration untouched", () => {
  for (const [suffix, bytes] of [
    ["-journal", "hot-journal-bytes"],
    ["-wal", "stale-wal-bytes"],
  ] as const) {
    const h = makeHost();
    assert.equal(h.runPy(h.friction("seed")).status, 0);
    const sidecar = `${h.root}${suffix}`;
    writeFileSync(sidecar, bytes, { mode: 0o600 });
    const refused = h.runCli(h.friction("fresh"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
    assert.equal(refused.status, 1, suffix);
    assert.ok(refused.stdout.includes(`inspect ${h.root}`), `${suffix}: ${refused.stdout}`);
    assert.equal(statSync(h.root).isDirectory(), true, suffix);
    assert.equal(readFileSync(sidecar, "utf8"), bytes, suffix);
    assert.equal(h.ledgerRows(), 1, suffix);
  }
});

void test("F1: late -journal arriving before staging commit aborts rename and rolls back", () => {
  const h = makeHost();
  assert.equal(h.runPy(h.friction("seed")).status, 0);
  const migrating = `${h.root}.migrating`;
  const staging = `${h.root}.sqlite.staging`;
  const journal = `${h.root}-journal`;
  const realRename = fs.renameSync;
  fs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    realRename(from, to);
    if (String(from) === h.root && String(to) === migrating) {
      writeFileSync(journal, "late-hot-journal", { mode: 0o600 });
    }
  };
  try {
    const out = sqliteReceipts(h.root, "late", 7, { fingerprint: "fp", ledger: h.ledger }, () => ({
      result: { status: 0, stdout: "ok\n", stderr: "" },
      streams: [],
      files: [],
    }));
    assert.ok(out !== undefined && "code" in out, JSON.stringify(out));
    assert.equal(statSync(h.root).isDirectory(), true);
    assert.equal(existsSync(`${h.root}.migrating`), false);
    assert.equal(existsSync(staging), false);
    assert.equal(readFileSync(journal, "utf8"), "late-hot-journal");
  } finally {
    fs.renameSync = realRename;
  }
});

void test("F2: concurrent unset-backend calls against a SQLite store suffer zero busy refusals", async () => {
  const h = makeHost();
  assert.equal(h.runCli(h.friction("warm"), { AO_IDEMPOTENCY_BACKEND: "sqlite" }).status, 0);
  for (let wave = 0; wave < 2; wave += 1) {
    const calls = Array.from({ length: 12 }, (_, i) =>
      h.runCliAsync(h.friction(`w${wave}-k${i}`, `note ${wave}-${i}`)),
    );
    const results = await Promise.all(calls);
    const failures = results.filter((r) => r.status !== 0);
    assert.deepEqual(failures, [], `wave ${wave}: ${JSON.stringify(failures)}`);
  }
  assert.equal(h.ledgerRows(), 25);
});

void test("F3: foreign v1 DB with garbage or hot -journal is refused untouched, while own hot journal recovers", () => {
  const garbage = makeHost();
  const gdb = new DatabaseSync(garbage.root);
  gdb.exec("CREATE TABLE other(a); PRAGMA user_version=1;");
  gdb.close();
  chmodSync(garbage.root, 0o600);
  writeFileSync(`${garbage.root}-journal`, "not-a-journal", { mode: 0o600 });
  const gMainBefore = readFileSync(garbage.root);
  const gJBefore = readFileSync(`${garbage.root}-journal`);
  for (const extra of [{ AO_IDEMPOTENCY_BACKEND: "sqlite" }, {}]) {
    const res = garbage.runCli(garbage.friction("k1"), extra);
    assert.equal(res.status, 1, JSON.stringify(extra));
    assert.deepEqual(readFileSync(garbage.root), gMainBefore);
    assert.deepEqual(readFileSync(`${garbage.root}-journal`), gJBefore);
  }
  assert.equal(garbage.ledgerRows(), 0);

  const foreignHot = makeHost();
  writeHotJournal(
    foreignHot.root,
    (fdb) => fdb.exec("CREATE TABLE other(a TEXT); PRAGMA user_version=1;"),
    (fdb) => {
      const ins = fdb.prepare("INSERT INTO other VALUES (?)");
      for (let i = 0; i < 20; i += 1) ins.run("x".repeat(1000));
    },
  );
  const fMainBefore = readFileSync(foreignHot.root);
  const fJBefore = readFileSync(`${foreignHot.root}-journal`);
  for (const extra of [{ AO_IDEMPOTENCY_BACKEND: "sqlite" }, {}]) {
    const res = foreignHot.runCli(foreignHot.friction("k1"), extra);
    assert.equal(res.status, 1, JSON.stringify(extra));
    assert.deepEqual(readFileSync(foreignHot.root), fMainBefore);
    assert.deepEqual(readFileSync(`${foreignHot.root}-journal`), fJBefore);
  }
  assert.equal(foreignHot.ledgerRows(), 0);

  const ownHot = makeHost();
  const first = ownHot.runCli(ownHot.friction("k1"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
  assert.equal(first.status, 0);
  const db = new DatabaseSync(ownHot.root);
  const rows = db.prepare("SELECT name, body, finished, written_ms FROM receipts").all() as {
    name: string;
    body: string;
    finished: number;
    written_ms: number;
  }[];
  db.close();
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.ok(row !== undefined);
  rmSync(ownHot.root, { force: true });
  writeHotJournal(
    ownHot.root,
    (odb) => {
      odb.exec(`${RECEIPTS_TABLE}; PRAGMA user_version=1;`);
      odb
        .prepare("INSERT INTO receipts VALUES (?, ?, ?, ?)")
        .run(row.name, row.body, row.finished, row.written_ms);
    },
    (odb) => {
      const ins = odb.prepare("INSERT INTO receipts VALUES (?, ?, 0, 1)");
      for (let i = 0; i < 20; i += 1) ins.run(`u${i}`, "x".repeat(1000));
    },
  );
  const recovered = ownHot.runCli(ownHot.friction("k1"));
  assert.deepEqual(recovered, first);
  assert.equal(existsSync(`${ownHot.root}-journal`), false);
  assert.equal(ownHot.ledgerRows(), 1);
  const checkDb = new DatabaseSync(ownHot.root, { readOnly: true });
  try {
    assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM receipts").get()?.n, 1);
  } finally {
    checkDb.close();
  }
});

void test("F4: lone stray .sqlite.staging-wal beside a legacy directory stops migration untouched", () => {
  const h = makeHost();
  assert.equal(h.runPy(h.friction("seed")).status, 0);
  const stray = `${h.root}.sqlite.staging-wal`;
  writeFileSync(stray, "important-external-file", { mode: 0o600 });
  const refused = h.runCli(h.friction("fresh"), { AO_IDEMPOTENCY_BACKEND: "sqlite" });
  assert.equal(refused.status, 1);
  assert.ok(refused.stdout.includes(`inspect ${h.root}`), refused.stdout);
  assert.equal(statSync(h.root).isDirectory(), true);
  assert.equal(readFileSync(stray, "utf8"), "important-external-file");
  assert.equal(h.ledgerRows(), 1);
});
