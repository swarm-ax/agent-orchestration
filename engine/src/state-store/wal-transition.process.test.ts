import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import {
  openOrCreateLineageStore,
  openSafeLineageReader,
  STATE_STORE_SCHEMA_DDL,
} from "./entry.ts";

function fixture(t: TestContext, sql = "") {
  const dir = mkdtempSync(join(tmpdir(), "wal-transition-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "db");
  writeFileSync(path, "", { mode: 0o600 });
  if (sql !== "zero") {
    using db = new DatabaseSync(path);
    db.exec("PRAGMA page_size=4096; PRAGMA journal_mode=WAL;" + sql);
  }
  return path;
}
function journal(path: string, pages = 0, records = 0, sector = 512) {
  const bytes = Buffer.alloc(Math.min(512, sector));
  bytes.write("d9d505f920a163d7", "hex");
  bytes.writeUInt32BE(records, 8);
  bytes.writeUInt32BE(pages, 16);
  bytes.writeUInt32BE(sector, 20);
  bytes.writeUInt32BE(4096, 24);
  writeFileSync(path + "-journal", bytes, { mode: 0o600 });
}
function check(path: string, reader: boolean, expected: string, busyTimeoutMs = 1500) {
  const open = reader ? openSafeLineageReader : openOrCreateLineageStore;
  const result = open(path, { busyTimeoutMs });
  try {
    assert.equal(result.kind === "error" ? result.reason : result.kind, expected);
    if (result.kind === "ok")
      assert.equal(
        result.store.db.prepare("SELECT schema_version FROM meta").get()?.schema_version,
        4,
      );
  } finally {
    if (result.kind === "ok") result.store.close();
  }
}
function untouched(
  path: string,
  reader: boolean,
  reason = "state-store-unavailable",
  shm: Buffer | null = null,
) {
  const snapshot = () =>
    ["", "-journal", "-wal", "-shm"].map((s) =>
      existsSync(path + s) ? readFileSync(path + s) : null,
    );
  const before = snapshot();
  assert.deepEqual(before.slice(2), [null, shm]);
  check(path, reader, reason, 40);
  assert.deepEqual(snapshot(), before);
}

// Start the hold interval only after the parent acknowledges the acquired lock.
// For a timeout the child keeps the lock until the parent closes stdin.
const holder = `
import fcntl, os, select, sqlite3, sys
path, phase, schema = sys.argv[1:]
if phase == "commit":
    db = sqlite3.connect(path)
    db.executescript("BEGIN IMMEDIATE;" + schema)
else:
    file = open(path, "r+b")
    fcntl.lockf(file, fcntl.LOCK_EX, 0x203, 0x40000000)
sys.stdout.write("ready\\n")
sys.stdout.flush()
if sys.stdin.readline() == "release\\n":
    select.select([sys.stdin], [], [], 0.080)
    if phase == "commit":
        db.commit()
        db.close()
    else:
        if phase in ("zero", "finish"):
            file.write(open(path + ".v4", "rb").read())
            file.truncate()
            file.flush()
        if phase != "zero":
            os.unlink(path + "-journal")
else:
    sys.stdin.read()
`;
const v4 = STATE_STORE_SCHEMA_DDL + "; INSERT INTO meta VALUES(1,4,1,1)";
async function concurrent(path: string, phase: string, reader: boolean, timeout = false) {
  const child = spawn("python3", ["-c", holder, path, phase, v4], {
    stdio: ["pipe", "pipe", "inherit"],
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  const closed = once(child, "close");
  try {
    const ready = new Promise<string>((resolve) => {
      let line = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        line += chunk;
        if (line.includes("\n")) resolve(line);
      });
    });
    assert.equal(await Promise.race([ready, closed]), "ready\n");
    child.stdin.write(timeout ? "hold\n" : "release\n");
    check(path, reader, timeout ? "state-store-locked" : "ok", timeout ? 40 : 1500);
  } finally {
    child.stdin.end();
    assert.equal((await closed)[0], 0);
  }
}
for (const migration of [false, true]) {
  for (const reader of [false, true]) {
    for (const timeout of [false, true]) {
      void test(`C13: ${reader ? "reader" : "writer"} during ${migration ? "v3 migration" : "creation"} before journal unlink, ${timeout ? "timeout" : "release"}`, async (t) => {
        const ddl = STATE_STORE_SCHEMA_DDL.split("CREATE TABLE IF NOT EXISTS pr_lineage")[0];
        const path = fixture(t, migration ? ddl + "; INSERT INTO meta VALUES(1,3,1,1)" : "");
        const main = readFileSync(path);
        assert.deepEqual([...main.subarray(18, 20)], [2, 2]);
        if (!migration) assert.equal(main.length, 4096);
        journal(path, migration ? main.length / 4096 : 0, migration ? 1 : 0);
        // Readers need a completed v4 store when the creator releases the lock.
        if (reader) writeFileSync(path + ".v4", readFileSync(fixture(t, v4)));
        await concurrent(path, reader ? "finish" : "unlink", reader, timeout);
      });
    }
  }
}
void test("C13: only a writer can recover an interrupted empty WAL switch", (t) => {
  const path = fixture(t);
  for (const [pages, records, sector] of [
    [1, 0, 512],
    [0, 1, 512],
    [0, 0, 1024],
    [0, 0, 256],
  ] as const) {
    journal(path, pages, records, sector);
    untouched(path, true);
    untouched(path, false);
  }
  journal(path);
  untouched(path, true);
  // A leftover shared-memory file must not turn a dead creator into a live schema retry.
  const shm = Buffer.alloc(32768);
  writeFileSync(path + "-shm", shm, { mode: 0o600 });
  untouched(path, true, "state-store-unavailable", shm);
  rmSync(path + "-shm");
  check(path, false, "ok");
});
void test("C13: persistent journals on foreign or future stores stay untouched", (t) => {
  for (const sql of [
    "CREATE VIEW v AS SELECT 1",
    v4 + "; UPDATE meta SET schema_version=5",
    "",
    v4,
  ]) {
    const path = fixture(t, sql);
    for (const valid of [false, true]) {
      if (valid && !sql) continue;
      if (valid) journal(path);
      else writeFileSync(path + "-journal", Buffer.alloc(512), { mode: 0o600 });
      const reason =
        valid && sql.includes("=5") ? "state-store-unsupported" : "state-store-unavailable";
      untouched(path, true, reason);
      untouched(path, false, reason);
    }
  }
});
void test("C13: reader waits on a locked zero-byte store and refuses a permanent one", async (t) => {
  const path = fixture(t, "zero");
  untouched(path, true);
  writeFileSync(path + ".v4", readFileSync(fixture(t, v4)));
  await concurrent(path, "zero", true, true);
  await concurrent(path, "zero", true);
});
void test("C13: reader waits for the schema commit only with WAL sidecars", async (t) => {
  const path = fixture(t);
  untouched(path, true);
  await concurrent(path, "commit", true);
});
