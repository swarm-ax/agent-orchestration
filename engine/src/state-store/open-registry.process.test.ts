// Regression tests for #2067 round 2 F1 (data-loss class): no raw POSIX fd open/close on
// db, -wal, -shm or -journal while a DatabaseSync connection on that file is open in this process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import {
  LINEAGE_ACTIONS,
  openExistingStore,
  openOrCreateLineageStore,
  openSafeLineageReader,
  openStateReader,
  openStateStore,
  STATE_STORE_SCHEMA_DDL,
  validateSnapshotFiles,
} from "./entry.ts";
import { openStateSnapshot } from "./snapshot.ts";

const ROOT = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-r2-reg-")));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const STORE_ENTRY = new URL("./entry.ts", import.meta.url).href;

const COMPETING_B = `
  import { openOrCreateLineageStore } from ${JSON.stringify(STORE_ENTRY)};
  const [target, mode] = process.argv.slice(1);
  const busyTimeoutMs = mode === "short" ? 80 : 1500;
  const opened = openOrCreateLineageStore(target, { nowMs: 2, busyTimeoutMs });
  if (opened.kind !== "ok") {
    process.stdout.write(JSON.stringify({ phase: "open", kind: opened.kind, reason: opened.reason }));
    process.exit(0);
  }
  try {
    opened.store.tx((db) => {
      db.prepare("INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('b_row', 9, 2)").run();
    });
    process.stdout.write(JSON.stringify({ phase: "tx", kind: "ok" }));
  } catch (err) {
    process.stdout.write(JSON.stringify({ phase: "tx", kind: "locked", errcode: err?.errcode }));
  } finally {
    opened.store.close();
  }
`;

function runB(target: string, mode: "short" | "commit") {
  const res = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", COMPETING_B, target, mode],
    {
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as {
    phase: string;
    kind: string;
    reason?: string;
    errcode?: number;
  };
}

void test("2067-r2 F1 (data-loss): nested reader, validator, writer, and snapshot inside tx never drop POSIX locks", () => {
  for (const variant of [
    "nested-reader",
    "nested-validator",
    "nested-writer",
    "nested-snapshot",
  ] as const) {
    const dbPath = join(ROOT, `ab-${variant}.db`);
    const opened = openOrCreateLineageStore(dbPath, { nowMs: 1 });
    assert.equal(opened.kind, "ok", variant);
    const { store } = opened;
    let bDuringTx: ReturnType<typeof runB> | undefined;
    try {
      store.tx((db) => {
        db.prepare(
          "INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('a1', 1, 1)",
        ).run();
        if (variant === "nested-reader") {
          const nested = openSafeLineageReader(dbPath);
          assert.deepEqual(nested, {
            kind: "error",
            reason: "state-store-locked",
            cause: "the state store is locked",
            action: LINEAGE_ACTIONS.locked,
          });
        } else if (variant === "nested-validator") {
          assert.equal(validateSnapshotFiles(dbPath), "busy");
        } else if (variant === "nested-writer") {
          const nested = openOrCreateLineageStore(dbPath, { nowMs: 3 });
          assert.deepEqual(nested, {
            kind: "error",
            reason: "state-store-locked",
            cause: "the state store is locked",
            action: LINEAGE_ACTIONS.locked,
          });
        } else {
          assert.throws(() => openStateSnapshot(dbPath), /busy|already open/i);
        }
        // Competing process B MUST see SQLITE_BUSY while A holds store.tx().
        bDuringTx = runB(dbPath, "short");
        db.prepare(
          "INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('a2', 2, 1)",
        ).run();
      });
    } finally {
      store.close();
    }
    assert.ok(
      bDuringTx !== undefined && bDuringTx.kind !== "ok",
      `${variant}: B bypassed lock: ${JSON.stringify(bDuringTx)}`,
    );

    // After A commits and closes, B commits cleanly and all three rows survive.
    const bAfter = runB(dbPath, "commit");
    assert.deepEqual(bAfter, { phase: "tx", kind: "ok" }, variant);

    const verify = openSafeLineageReader(dbPath);
    assert.equal(verify.kind, "ok", variant);
    try {
      const names = (
        verify.store.db
          .prepare("SELECT stream_name FROM rollup_cursors ORDER BY stream_name")
          .all() as {
          stream_name: string;
        }[]
      ).map((r) => r.stream_name);
      assert.deepEqual(names, ["a1", "a2", "b_row"], variant);
    } finally {
      verify.store.close();
    }
  }
});

void test("2067-r2 F1 (spy): no opener/reader/validator opens any fd on db/-wal/-shm/-journal while store is open", () => {
  const dbPath = join(ROOT, "spy.db");
  const aliasPath = join(ROOT, "spy-alias.db");
  const opened = openOrCreateLineageStore(dbPath, { nowMs: 1 });
  assert.equal(opened.kind, "ok");
  symlinkSync(dbPath, aliasPath);

  const openedPaths: string[] = [];
  const origOpenSync = fs.openSync;
  fs.openSync = ((p: fs.PathLike, ...rest: unknown[]) => {
    openedPaths.push(String(p));
    return (origOpenSync as (...a: unknown[]) => number)(p, ...rest);
  }) as typeof fs.openSync;
  syncBuiltinESMExports();
  try {
    assert.equal(openSafeLineageReader(dbPath).kind, "error");
    assert.equal(openSafeLineageReader(aliasPath).kind, "error");
    assert.equal(validateSnapshotFiles(dbPath), "busy");
    assert.equal(validateSnapshotFiles(aliasPath), "busy");
    assert.equal(openOrCreateLineageStore(dbPath, { nowMs: 2 }).kind, "error");
    assert.equal(openOrCreateLineageStore(aliasPath, { nowMs: 2 }).kind, "error");
    assert.throws(() => openStateSnapshot(dbPath));
    assert.throws(() => openStateSnapshot(aliasPath));
    assert.throws(() => openExistingStore(dbPath));
  } finally {
    fs.openSync = origOpenSync;
    syncBuiltinESMExports();
    opened.store.close();
  }
  assert.deepEqual(
    openedPaths,
    [],
    `unexpected fd opens while store was open: ${JSON.stringify(openedPaths)}`,
  );
});

void test("2067-r2 F1 (cleanup): registry releases on close, double-close, and open/init throws", () => {
  const dbPath = join(ROOT, "cleanup.db");
  const w = openOrCreateLineageStore(dbPath, { nowMs: 1 });
  assert.equal(w.kind, "ok");
  assert.equal(validateSnapshotFiles(dbPath), "busy");
  w.store.close();
  w.store.close(); // idempotent close must not corrupt registry
  assert.equal(validateSnapshotFiles(dbPath), "ok");
  const r = openSafeLineageReader(dbPath);
  assert.equal(r.kind, "ok");
  assert.equal(validateSnapshotFiles(dbPath), "busy");
  r.store.close();
  assert.equal(validateSnapshotFiles(dbPath), "ok");

  // Throw during openStateStore (beforeWrite throws) must release registry entry.
  assert.throws(() =>
    openStateStore(dbPath, {
      nowMs: 2,
      beforeWrite: () => {
        throw new Error("boom");
      },
    }),
  );
  assert.equal(validateSnapshotFiles(dbPath), "ok");

  // Throw during openStateReader and openExistingStore (non-WAL / schema mismatch) must release.
  const delV3 = join(ROOT, "del-v3.db");
  const seed = new DatabaseSync(delV3);
  const cut3 = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  seed.exec(STATE_STORE_SCHEMA_DDL.slice(0, cut3));
  seed.prepare("INSERT INTO meta VALUES (1, 3, 1, 1)").run();
  seed.close();
  chmodSync(delV3, 0o600);
  assert.throws(() => openStateReader(delV3));
  assert.throws(() => openExistingStore(delV3));
  assert.equal(validateSnapshotFiles(delV3), "ok");
  const migrated = openOrCreateLineageStore(delV3, { nowMs: 3 });
  assert.equal(migrated.kind, "ok");
  migrated.store.close();
});
