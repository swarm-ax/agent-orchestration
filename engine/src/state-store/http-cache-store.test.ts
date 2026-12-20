import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import {
  clearEffortCeiling,
  deleteEtagEntry,
  getActiveEffortCeiling,
  getEtagEntry,
  listActiveEffortCeilings,
  openStateReader,
  openStateStore,
  pruneExpiredEffortCeilings,
  pruneExpiredEtagEntries,
  putEtagEntry,
  recordEffortCeiling,
  STATE_STORE_SCHEMA_DDL,
  type EffortCeiling,
  type PutEtagEntryInput,
} from "./entry.ts";

const entry = {
  cacheKey: "repo:example",
  etag: 'W/"abc"',
  body: '{"hello":"world"}',
  fetchedAtMs: 100,
  expiresAtMs: 200,
  updatedAtMs: 100,
} satisfies PutEtagEntryInput;

const ceiling = {
  scopeKey: "provider:model",
  maxEffort: "medium",
  reason: "Provider limited effort",
  source: "runtime",
  recordedAtMs: 100,
  expiresAtMs: 200,
} satisfies EffortCeiling;

function tempPath(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "http-cache-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "state.db");
}

function setup(t: TestContext) {
  const store = openStateStore(tempPath(t));
  t.after(() => store.close());
  return store;
}

void test("v1 migration rolls back v2 and v3 tables when the v3 migration fails", (t) => {
  const path = tempPath(t);
  using legacy = new DatabaseSync(path);
  const v1End = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS review_adjudications");
  assert.ok(v1End > 0);
  legacy.exec(`
    PRAGMA journal_mode=WAL;
    ${STATE_STORE_SCHEMA_DDL.slice(0, v1End)}
    INSERT INTO meta VALUES (1, 1, 42, 42);
  `);
  legacy.exec("CREATE INDEX effort_ceilings ON selection_rollup(total_count)");
  assert.throws(
    () => openStateStore(path),
    (error: unknown) => error instanceof Error && error.message.includes("effort_ceilings"),
  );
  assert.equal(legacy.prepare("SELECT schema_version FROM meta").get()?.schema_version, 1);
  assert.deepEqual(
    legacy
      .prepare(
        "SELECT name FROM sqlite_master WHERE name IN ('review_adjudications', 'etag_cache')",
      )
      .all(),
    [],
  );
});

void test("v2 migration preserves adjudications and all prior rollups", (t) => {
  const path = tempPath(t);
  using legacy = new DatabaseSync(path);
  const v2End = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS etag_cache");
  assert.ok(v2End > 0);
  legacy.exec(`
    PRAGMA journal_mode=WAL;
    ${STATE_STORE_SCHEMA_DDL.slice(0, v2End)}
    INSERT INTO meta VALUES (1, 2, 42, 42);
    INSERT INTO selection_rollup VALUES ('existing', 4, 3, 1, 50, 42);
    INSERT INTO review_adjudications(
      repo, ref_key, round_run_id, finding_id, original_class, adjudicated_class,
      reason_code, note, actor_role, actor_run_id, created_at_ms, updated_at_ms
    ) VALUES ('repo', 'pr:1', 'round', 'finding', 'regression-vs-base', 'blocking',
      'confirmed', 'Review decision', 'owner', 'run', 42, 42);
    INSERT INTO reviewer_calibration_rollup(model_id, stratum_key, snapshot_epoch, eff_pr_weight, last_event_ms)
      VALUES ('reviewer', 'stratum', 'epoch', 4.5, 42);
    INSERT INTO orchestrator_adjudication_rollup(actor_model, finding_tier, total_opportunities, last_event_ms)
      VALUES ('actor', 'hard', 3, 42);
  `);
  assert.throws(() => openStateReader(path), { found: 2, expected: 3 });

  const tables = [
    "selection_rollup",
    "review_adjudications",
    "reviewer_calibration_rollup",
    "orchestrator_adjudication_rollup",
  ];
  const snapshot = tables.map((table) => legacy.prepare(`SELECT * FROM ${table}`).all());
  legacy.exec(`
    CREATE TRIGGER fail_migration BEFORE UPDATE OF schema_version ON meta
    BEGIN SELECT RAISE(ABORT, 'metadata update failed'); END;
  `);
  assert.throws(() => openStateStore(path, { nowMs: 50 }), { message: "metadata update failed" });
  assert.equal(legacy.prepare("SELECT schema_version FROM meta").get()?.schema_version, 2);
  assert.deepEqual(
    legacy
      .prepare("SELECT name FROM sqlite_master WHERE name IN ('etag_cache', 'effort_ceilings')")
      .all(),
    [],
  );
  legacy.exec("DROP TRIGGER fail_migration");
  const store = openStateStore(path, { nowMs: 50 });
  t.after(() => store.close());
  assert.deepEqual(
    tables.map((table) => store.db.prepare(`SELECT * FROM ${table}`).all()),
    snapshot,
  );
  const meta = store.db.prepare("SELECT * FROM meta").get();
  assert.equal(meta?.schema_version, 3);
  assert.equal(meta.created_at_ms, 42);
  assert.equal(meta.updated_at_ms, 50);
  putEtagEntry(store, entry);
  recordEffortCeiling(store, ceiling);
  assert.deepEqual(getEtagEntry(store, entry.cacheKey, 199), { ...entry, stale: false });
  assert.deepEqual(getActiveEffortCeiling(store, ceiling.scopeKey, 199), ceiling);
});

void test("fresh v3 persists ETag entries and effort ceilings across reopen", (t) => {
  const path = tempPath(t);
  const store = openStateStore(path);
  try {
    assert.equal(store.db.prepare("SELECT schema_version FROM meta").get()?.schema_version, 3);
    assert.equal(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    putEtagEntry(store, entry);
    recordEffortCeiling(store, ceiling);
  } finally {
    store.close();
  }
  const reader = openStateReader(path);
  try {
    assert.deepEqual(getEtagEntry(reader, entry.cacheKey, 200), { ...entry, stale: true });
    assert.deepEqual(getActiveEffortCeiling(reader, ceiling.scopeKey, 199), ceiling);
  } finally {
    reader.close();
  }
});

void test("ETag CRUD retains stale validators and only prunes at the cutoff", (t) => {
  const store = setup(t);
  assert.equal(getEtagEntry(store, entry.cacheKey, 100), undefined);
  putEtagEntry(store, entry);
  assert.deepEqual(getEtagEntry(store, entry.cacheKey, 199), { ...entry, stale: false });
  assert.deepEqual(getEtagEntry(store, entry.cacheKey, 200), { ...entry, stale: true });
  assert.equal(pruneExpiredEtagEntries(store, 199), 0);

  const revision = { ...entry, etag: '"new"', body: "", fetchedAtMs: 201, updatedAtMs: 201 };
  putEtagEntry(store, revision);
  const permanent = { ...entry, cacheKey: "permanent", expiresAtMs: null };
  putEtagEntry(store, permanent);
  assert.deepEqual(getEtagEntry(store, entry.cacheKey, 201), { ...revision, stale: true });
  assert.equal(pruneExpiredEtagEntries(store, 200), 1);
  assert.equal(getEtagEntry(store, entry.cacheKey, 201), undefined);
  assert.deepEqual(getEtagEntry(store, permanent.cacheKey), { ...permanent, stale: false });
  assert.equal(deleteEtagEntry(store, permanent.cacheKey), true);
  assert.equal(deleteEtagEntry(store, permanent.cacheKey), false);
});

void test("ETag cap evicts by update time and breaks ties by key", (t) => {
  const store = setup(t);
  const put = (cacheKey: string, updatedAtMs: number, maxEntries?: number) =>
    putEtagEntry(
      store,
      { ...entry, cacheKey, updatedAtMs },
      maxEntries === undefined ? {} : { maxEntries },
    );
  const keys = () =>
    store.db
      .prepare("SELECT cache_key FROM etag_cache ORDER BY cache_key")
      .all()
      .map((row) => row.cache_key);
  put("a", 100);
  put("z", 80);
  put("b", 100);
  put("c", 120, 2);
  assert.deepEqual(keys(), ["b", "c"]);
  put("b", 130, 2);
  put("d", 140, 2);
  assert.deepEqual(keys(), ["b", "d"]);
  put("e", 150, 0);
  assert.deepEqual(keys(), []);
});

void test("ETag writes validate their full input before changing the cache", (t) => {
  const store = setup(t);
  for (const invalid of [
    { cacheKey: "" },
    { etag: " " },
    { body: null },
    { fetchedAtMs: -1 },
    { expiresAtMs: Number.NaN },
    { updatedAtMs: Number.POSITIVE_INFINITY },
  ]) {
    assert.throws(() => putEtagEntry(store, { ...entry, ...invalid } as PutEtagEntryInput));
  }
  assert.throws(() => putEtagEntry(store, entry, { maxEntries: -1 }), RangeError);
  assert.throws(() => getEtagEntry(store, entry.cacheKey, Number.NaN), RangeError);
  assert.throws(() => pruneExpiredEtagEntries(store, -1), RangeError);
  assert.equal(getEtagEntry(store, entry.cacheKey, 100), undefined);
});

void test("effort ceilings can be replaced, listed, pruned and cleared by scope", (t) => {
  const store = setup(t);
  assert.equal(getActiveEffortCeiling(store, ceiling.scopeKey, 100), undefined);
  recordEffortCeiling(store, ceiling);
  assert.deepEqual(getActiveEffortCeiling(store, ceiling.scopeKey, 199), ceiling);
  assert.equal(getActiveEffortCeiling(store, ceiling.scopeKey, 200), undefined);
  const revision = {
    ...ceiling,
    maxEffort: "low",
    reason: "Updated",
    source: "retry",
    recordedAtMs: 150,
  };
  recordEffortCeiling(store, revision);
  const scoped = { ...ceiling, scopeKey: "provider:model@harness", expiresAtMs: 300 };
  recordEffortCeiling(store, scoped);
  assert.deepEqual(listActiveEffortCeilings(store, 199), [revision, scoped]);
  assert.deepEqual(listActiveEffortCeilings(store, 200), [scoped]);
  assert.equal(pruneExpiredEffortCeilings(store, 199), 0);
  assert.equal(pruneExpiredEffortCeilings(store, 200), 1);
  assert.equal(clearEffortCeiling(store, ceiling.scopeKey), false);
  assert.equal(clearEffortCeiling(store, scoped.scopeKey), true);
  assert.deepEqual(listActiveEffortCeilings(store, 200), []);
});

void test("effort ceilings require valid fields and a positive TTL", (t) => {
  const store = setup(t);
  for (const invalid of [
    { scopeKey: "" },
    { maxEffort: " " },
    { reason: "" },
    { source: null },
    { recordedAtMs: -1 },
    { expiresAtMs: Number.POSITIVE_INFINITY },
    { expiresAtMs: 99 },
    { expiresAtMs: 100 },
  ]) {
    assert.throws(() => recordEffortCeiling(store, { ...ceiling, ...invalid } as EffortCeiling));
  }
  assert.throws(() => listActiveEffortCeilings(store, Number.NaN), RangeError);
  assert.throws(() => getActiveEffortCeiling(store, ceiling.scopeKey, -1), RangeError);
  assert.throws(() => pruneExpiredEffortCeilings(store, -1), RangeError);
  assert.deepEqual(listActiveEffortCeilings(store, 0), []);
});
