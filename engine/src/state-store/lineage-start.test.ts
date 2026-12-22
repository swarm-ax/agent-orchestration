import assert from "node:assert/strict";
import {
  closeSync,
  copyFileSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import {
  applyScopeRatchet,
  lineageAccess,
  openLineageReader,
  openStateStore,
  recordInferredLineage,
  resolveLineageStart,
  SchemaVersionError,
  STATE_STORE_SCHEMA_DDL,
  STATE_STORE_SCHEMA_VERSION,
  type LineageAccess,
  type LineageStart,
  type StateReader,
  type StateStore,
} from "./entry.ts";

const REPO = "owner/repo";
const FILES = ["pkg/a.ts", "pkg/b.ts", "pkg/target.ts"];
const NEW_WORK = ["new/x.ts", "new/y.ts", "new/z.ts", "pkg/a.ts"];
const oid = (ch: string): string => ch.repeat(40);
const ENV = {};

function tempDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "lineage-start-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function openTemp(t: TestContext, path = join(tempDir(t), "state.sqlite")): StateStore {
  const store = openStateStore(path, { nowMs: 100 });
  t.after(() => store.close());
  return store;
}

function close(store: StateStore, prRef: string, head: string, nowMs = 100, files = FILES) {
  return recordInferredLineage(store, {
    repo: REPO,
    prRef,
    prodFiles: files,
    prodLoc: 100,
    linkedIssues: [],
    closedHeadSha: head,
    nowMs,
  });
}

const begin = (access: LineageAccess, prRef: string, files = FILES): LineageStart =>
  resolveLineageStart(access, {
    repo: REPO,
    prRef,
    prodFiles: files,
    prodLoc: 100,
    linkedIssues: [],
  });

const start = (store: StateStore | undefined, prRef: string, env = ENV, files = FILES) =>
  begin(lineageAccess(store, env), prRef, files);

void test("a follow-up PR with a new number inherits persisted lineage and starts at v2+ r1 ratcheted", (t) => {
  const store = openTemp(t);
  const root = close(store, "pr:10", oid("1"), 100);
  assert.equal(root.entry.depth, 0);
  assert.equal(root.entry.lineageId.startsWith("~"), true);

  const b = start(store, "pr:11");
  assert.equal(b.status, "lineage");
  assert.equal(b.parent?.prRef, "pr:10");
  assert.deepEqual([b.depth, b.version, b.round, b.scopeRatchet], [1, 2, 1, true]);
  assert.deepEqual(applyScopeRatchet({ other: 2, security: 1 }, { lineageDepth: b.depth }), {
    "follow-up": 2,
    security: 1,
  });

  const recorded = close(store, "pr:11", oid("2"), 200);
  assert.equal(recorded.entry.lineageId, root.entry.lineageId);
  assert.equal(recorded.entry.depth, 1);
  const c = start(store, "pr:12");
  assert.deepEqual([c.depth, c.version, c.round, c.scopeRatchet], [2, 3, 1, true]);

  const unrelated = start(store, "pr:13", ENV, ["other/x.ts"]);
  assert.deepEqual([unrelated.status, unrelated.depth, unrelated.version], ["lineage", 0, 1]);
  assert.equal(unrelated.scopeRatchet, false);
  const listed = [oid("a")] as unknown as string;
  for (const bad of ["abc1234", `${oid("a")}0`, `z${oid("a")}`, oid("A"), listed])
    assert.throws(() => close(store, "pr:14", bad, 300), RangeError);
});

void test("applyScopeRatchet ports the Python projected() ratchet cases", () => {
  const counts = { other: 2, security: 1, hang: 1 };
  assert.deepEqual(applyScopeRatchet({ other: 2, security: 1 }, { lineageDepth: 0 }), {
    other: 2,
    security: 1,
  });
  assert.deepEqual(applyScopeRatchet(counts, { lineageDepth: 1 }), {
    "follow-up": 2,
    security: 1,
    hang: 1,
  });
  assert.deepEqual(applyScopeRatchet(counts, { lineageDepth: 1, blockOtherInDelta: true }), counts);
  const boolDepth = true as unknown as number;
  assert.deepEqual(applyScopeRatchet({ other: 1 }, { lineageDepth: boolDepth }), { other: 1 });
  assert.deepEqual(
    applyScopeRatchet({ other: 1 }, { lineageDepth: 2, scope: "merge-resolution" }),
    { other: 1 },
  );
  assert.deepEqual(applyScopeRatchet({ other: 1, "follow-up": 1 }, { scope: "delta" }), {
    "follow-up": 2,
  });
  assert.deepEqual(applyScopeRatchet({ other: 1 }, { delta: true }), { "follow-up": 1 });
  assert.deepEqual(applyScopeRatchet({ security: 1 }, { lineageDepth: 3 }), { security: 1 });
});

void test("the Scope Ratchet needs an integer lineage depth", () => {
  assert.deepEqual(applyScopeRatchet({ other: 1 }, {}), { other: 1 });
  for (const lineageDepth of [1.5, Number.POSITIVE_INFINITY, Number.NaN])
    assert.deepEqual(applyScopeRatchet({ other: 1 }, { lineageDepth }), { other: 1 });
});

void test("AO_NO_DAEMON, the Python engine, and a missing store degrade to no lineage", (t) => {
  const store = openTemp(t);
  close(store, "pr:10", oid("1"), 100);
  const cases = [
    [store, { AO_NO_DAEMON: "1" }, "daemon-disabled"],
    [store, { AO_ENGINE: "python" }, "python-engine"],
    [undefined, ENV, "no-state-store"],
  ] as const;
  for (const [source, env, reason] of cases) {
    assert.equal(lineageAccess(source, env).ok, false);
    const off = start(source, "pr:11", env);
    assert.equal(off.status, "no-lineage");
    assert.deepEqual([off.depth, off.version, off.round, off.scopeRatchet], [0, 1, 1, false]);
    assert.equal(off.reason, reason);
    assert.ok(off.detail.length > 0);
  }
  for (const path of [undefined, ""]) {
    const none = openLineageReader(path, ENV);
    assert.equal(none.ok ? "ok" : none.reason, "no-state-store");
  }
  const missing = openLineageReader(join(tempDir(t), "missing.sqlite"), ENV);
  assert.equal(missing.ok ? "ok" : missing.reason, "state-store-unavailable");
  const disabled = openLineageReader(store.path, { AO_NO_DAEMON: "1" });
  assert.equal(disabled.ok ? "ok" : disabled.reason, "daemon-disabled");
  const python = openLineageReader(store.path, { AO_ENGINE: "python" });
  assert.equal(python.ok ? "ok" : python.reason, "python-engine");
  const reader = openLineageReader(store.path, ENV);
  assert.equal(reader.ok, true);
  reader.store.close();
});

void test("a number reused as the root of unrelated work starts a new lineage incarnation", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, ENV);
  const old = close(store, "pr:10", oid("1")).entry;
  close(store, "pr:11", oid("2"));

  const reused = close(store, "pr:10", oid("3"), 100, NEW_WORK).entry;
  assert.equal(reused.depth, 0);
  assert.notEqual(reused.lineageId, old.lineageId);
  const follower = begin(ok, "pr:12", NEW_WORK);
  assert.deepEqual(
    [follower.status === "lineage" ? follower.parent?.prRef : "", follower.depth],
    ["pr:10", 1],
  );
  // The old incarnation still continues through pr:11.
  const continued = begin(ok, "pr:13");
  assert.equal(continued.status === "lineage" ? continued.lineageId : "", old.lineageId);
  // Re-closing the reused root at the same head keeps its incarnation stable.
  assert.equal(close(store, "pr:10", oid("3"), 100, NEW_WORK).entry.lineageId, reused.lineageId);
});

void test("corrupt rows, missing tables, and locks fail closed with a reason", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, ENV);
  close(store, "pr:10", oid("1"));
  assert.equal(begin(ok, "pr:11").status, "lineage");

  const expectNoLineage = (access: LineageAccess, text: string) => {
    const failed = begin(access, "pr:11");
    assert.deepEqual(
      [failed.status, failed.version, failed.scopeRatchet],
      ["no-lineage", 1, false],
    );
    const why = failed.status === "no-lineage" ? [failed.reason, failed.detail] : [];
    assert.equal(why[0], "state-store-error");
    assert.equal(why[1]?.includes(text), true, why[1]);
  };

  const busy = Object.assign(new Error("database is locked"), { errcode: 5 });
  const locked: StateReader = {
    ...store,
    read() {
      throw busy;
    },
  };
  expectNoLineage(lineageAccess(locked, ENV), "database is locked");

  store.db.exec("UPDATE pr_lineage SET prod_files_json = '{'");
  expectNoLineage(ok, "JSON");
  store.db.exec(`UPDATE pr_lineage SET prod_files_json = '${JSON.stringify(FILES)}'`);
  assert.equal(begin(ok, "pr:11").status, "lineage");

  store.db.exec("DROP TABLE pr_lineage");
  expectNoLineage(ok, "no such table");
});

void test("a corrupt lineage page on disk fails closed instead of throwing", (t) => {
  const path = join(tempDir(t), "state.sqlite");
  const store = openStateStore(path, { nowMs: 100 });
  close(store, "pr:10", oid("1"));
  const root = store.db
    .prepare("SELECT rootpage FROM sqlite_master WHERE name = 'pr_lineage'")
    .get();
  const size = Number(store.db.prepare("PRAGMA page_size").get()?.page_size);
  store.close(); // The last close checkpoints the WAL into the main file.
  const fd = openSync(path, "r+");
  writeSync(fd, Buffer.alloc(size, 0xff), 0, size, (Number(root?.rootpage) - 1) * size);
  closeSync(fd);
  const reader = openLineageReader(path, ENV);
  assert.equal(reader.ok, true);
  t.after(() => reader.store.close());
  const failed = begin(reader, "pr:11");
  assert.deepEqual(
    [failed.status, failed.status === "no-lineage" ? failed.reason : ""],
    ["no-lineage", "state-store-error"],
  );
});

void test("committed lineage replays from a real WAL; a torn tail drops the last closing", (t) => {
  const dir = tempDir(t);
  const live = openTemp(t, join(dir, "live.sqlite"));
  close(live, "pr:10", oid("1"), 100);
  close(live, "pr:11", oid("2"), 200);
  assert.ok(statSync(`${live.path}-wal`).size > 32);
  const mainOnly = join(dir, "main-only.sqlite");
  copyFileSync(live.path, mainOnly);
  const withoutWal = openTemp(t, mainOnly);
  assert.equal(start(withoutWal, "pr:12").depth, 0, "records live only in the WAL");

  const replay = join(dir, "replay.sqlite");
  copyFileSync(live.path, replay);
  copyFileSync(`${live.path}-wal`, `${replay}-wal`);
  assert.equal(start(openTemp(t, replay), "pr:12").depth, 2);

  const torn = join(dir, "torn.sqlite");
  copyFileSync(live.path, torn);
  copyFileSync(`${live.path}-wal`, `${torn}-wal`);
  truncateSync(`${torn}-wal`, statSync(`${torn}-wal`).size - 1);
  assert.equal(start(openTemp(t, torn), "pr:12").depth, 1);
});

function writeV3(path: string): DatabaseSync {
  const legacy = new DatabaseSync(path);
  const v3End = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  assert.ok(v3End > 0);
  legacy.exec(`PRAGMA journal_mode=WAL; ${STATE_STORE_SCHEMA_DDL.slice(0, v3End)}`);
  legacy.exec("INSERT INTO meta VALUES (1, 3, 10, 20)");
  legacy.exec("INSERT INTO selection_rollup VALUES ('bucket', 7, 5, 2, 120, 20)");
  return legacy;
}

void test("a real v3 WAL is reported outdated by readers and migrates to v4 with its rows intact", (t) => {
  const dir = tempDir(t);
  const legacy = writeV3(join(dir, "v3.sqlite"));
  t.after(() => legacy.close());
  const fixture = join(dir, "fixture.sqlite");
  copyFileSync(join(dir, "v3.sqlite"), fixture);
  copyFileSync(join(dir, "v3.sqlite-wal"), `${fixture}-wal`);

  const reader = openLineageReader(fixture, ENV);
  assert.equal(reader.ok ? "ok" : reader.reason, "state-store-outdated");
  const outdated = begin(reader, "pr:11");
  assert.deepEqual(
    [outdated.status, outdated.version, outdated.scopeRatchet],
    ["no-lineage", 1, false],
  );

  const migrated = openTemp(t, fixture);
  assert.equal(migrated.db.prepare("SELECT schema_version FROM meta").get()?.schema_version, 4);
  assert.equal(
    migrated.db.prepare("SELECT total_count FROM selection_rollup").get()?.total_count,
    7,
  );
  close(migrated, "pr:10", oid("1"), 100);
  assert.equal(start(migrated, "pr:11").depth, 1);
  const upgraded = openLineageReader(fixture, ENV);
  assert.equal(upgraded.ok, true);
  upgraded.store.close();
});

void test("a store from a newer schema is refused by readers and writers instead of misread", (t) => {
  const path = join(tempDir(t), "newer.sqlite");
  const store = openStateStore(path, { nowMs: 1 });
  store.db.prepare("UPDATE meta SET schema_version = ?").run(STATE_STORE_SCHEMA_VERSION + 1);
  store.close();
  const reader = openLineageReader(path, ENV);
  assert.equal(reader.ok ? "ok" : reader.reason, "state-store-unsupported");
  assert.throws(() => openStateStore(path), SchemaVersionError);
});
