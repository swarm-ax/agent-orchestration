import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, linkSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import {
  openStateStore,
  openStateReader,
  openOrCreateLineageStore,
  openSafeLineageReader,
  STATE_STORE_SCHEMA_DDL,
} from "./entry.ts";

const limit = { timeout: PROCESS_HANG_TIMEOUT_MS };
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "posix-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "db");
}
void test("a live database cannot split committed rows across hard-link WALs", limit, (t) => {
  const path = fixture(t),
    alias = path + ".hard";
  const seed = openStateStore(path);
  seed.db.exec("CREATE TABLE events(id PRIMARY KEY, value); INSERT INTO events VALUES (1,'init')");
  seed.close();
  linkSync(path, alias);
  const first = openStateStore(path);
  let accepted = false;
  try {
    try {
      const second = openStateStore(alias);
      try {
        second.db.exec("INSERT INTO events VALUES (2,'committed-via-s2')");
        accepted = true;
      } finally {
        second.close();
      }
    } catch (error) {
      assert.ok(error instanceof Error && "errcode" in error && error.errcode === 5);
    }
    if (!accepted) first.db.exec("INSERT INTO events VALUES (2,'committed-via-s1')");
  } finally {
    first.close();
  }
  const reopened = openStateReader(path);
  try {
    assert.deepEqual(
      reopened.db
        .prepare("SELECT id FROM events ORDER BY id")
        .all()
        .map((row) => row.id),
      [1, 2],
    );
    assert.equal(accepted, false);
  } finally {
    reopened.close();
  }
});
for (const reader of [false, true])
  void test(
    "spilled DELETE journal honors timeout for " + (reader ? "reader" : "writer"),
    limit,
    async (t) => {
      const path = fixture(t),
        db = new DatabaseSync(path);
      db.exec(
        "PRAGMA journal_mode=DELETE;" +
          STATE_STORE_SCHEMA_DDL +
          "; INSERT INTO meta VALUES(1,3,1,1); CREATE TABLE bulk(x); INSERT INTO bulk VALUES(zeroblob(81920))",
      );
      db.close();
      chmodSync(path, 0o600);
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
 import {DatabaseSync} from "node:sqlite";
 const db=new DatabaseSync(process.argv[1]);
 db.exec("PRAGMA cache_size=2; BEGIN IMMEDIATE; UPDATE bulk SET x=randomblob(81920)");
 process.once("message",()=>setTimeout(()=>{db.exec("ROLLBACK");db.close();process.disconnect()},150));
 process.send("ready");
 `,
          path,
        ],
        { stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: PROCESS_HANG_TIMEOUT_MS },
      );
      t.after(() => {
        if (child.exitCode === null) child.kill();
      });
      const exit = once(child, "exit");
      await Promise.race([
        once(child, "message"),
        exit.then(() => {
          throw new Error("holder exited");
        }),
      ]);
      assert.ok(statSync(path + "-journal").size > 0);
      child.send("release after 150 ms");
      const result = (reader ? openSafeLineageReader : openOrCreateLineageStore)(path, {
        busyTimeoutMs: 750,
      });
      if (result.kind === "ok") result.store.close();
      await exit;
      if (reader) {
        assert.equal(result.kind, "error");
        assert.equal(result.reason, "state-store-outdated");
      } else assert.equal(result.kind, "ok");
    },
  );
void test("a WAL header reset with unchanged timestamps retries the snapshot", limit, (t) => {
  const path = fixture(t);
  openStateStore(path).close();
  chmodSync(path, 0o600);
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 import {DatabaseSync} from "node:sqlite";
 const db=new DatabaseSync(process.argv[1]);
 db.exec("UPDATE meta SET updated_at_ms=123");
 process.kill(process.pid,"SIGKILL");
 `,
      path,
    ],
    { timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.equal(result.signal, "SIGKILL");
  let reset = false;
  t.mock.method(Buffer.prototype, "equals", function (this: Buffer, b: Uint8Array) {
    if (!reset && this.length === 32 && b.length === 32) {
      reset = true;
      return false;
    }
    return Buffer.compare(this, b) === 0;
  });
  const opened = openSafeLineageReader(path);
  assert.equal(reset, true);
  assert.equal(opened.kind, "ok");
  try {
    assert.equal(
      opened.store.db.prepare("SELECT updated_at_ms FROM meta").get()?.updated_at_ms,
      123,
    );
  } finally {
    opened.store.close();
  }
});

void test(
  "DELETE exclusive lock takes precedence over foreign schema without a journal",
  limit,
  (t) => {
    const path = fixture(t);
    using holder = new DatabaseSync(path);
    chmodSync(path, 0o600);
    holder.exec("PRAGMA journal_mode=DELETE; CREATE TABLE probe(id INTEGER); BEGIN EXCLUSIVE");
    assert.ok(statSync(path).size > 0);
    assert.equal(statSync(path + "-journal", { throwIfNoEntry: false }), undefined);
    for (const open of [openOrCreateLineageStore, openSafeLineageReader]) {
      const result = open(path, { busyTimeoutMs: 50 });
      assert.equal(result.kind, "error");
      assert.equal(result.reason, "state-store-locked");
    }
    holder.exec("ROLLBACK");
    const result = openOrCreateLineageStore(path);
    assert.equal(result.kind, "error");
    assert.equal(result.reason, "state-store-unavailable");
  },
);
