import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  applyBacklogEvents,
  applySelectionDeltas,
  claimOutboxBatch,
  countActiveSlots,
  deleteGate,
  enqueueEvidence,
  getBacklogBalance,
  getGate,
  getProviderRuntimeState,
  getRollupCursor,
  getSelectionRollup,
  IdempotencyConflictError,
  listBacklogEvents,
  listGates,
  lookupReceipt,
  markOutboxDone,
  markOutboxFailed,
  openStateReader,
  openStateStore,
  pruneExpiredReceipts,
  reapExpiredGates,
  recordReceipt,
  releaseSlot,
  renewSlot,
  SchemaVersionError,
  setProviderRuntimeState,
  sqliteCode,
  STATE_STORE_SCHEMA_VERSION,
  tryAcquireSlot,
  upsertGate,
  type StateStore,
} from "./entry.ts";

function makeTempDbPath(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "state-store-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "state.sqlite");
}

function openTempStore(
  t: TestContext,
  options?: { busyTimeoutMs?: number; nowMs?: number },
): { path: string; store: StateStore } {
  const path = makeTempDbPath(t);
  const store = openStateStore(path, options);
  t.after(() => store.close());
  return { path, store };
}

void test("opens in WAL mode with synchronous=NORMAL, foreign_keys=ON, and validates options", (t) => {
  const { path, store } = openTempStore(t, { busyTimeoutMs: 2500, nowMs: 100 });
  assert.equal(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(store.db.prepare("PRAGMA synchronous").get()?.synchronous, 1);
  assert.equal(store.db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  assert.equal(store.db.prepare("PRAGMA busy_timeout").get()?.timeout, 2500);
  const meta = store.db.prepare("SELECT schema_version FROM meta WHERE singleton = 1").get();
  assert.equal(meta?.schema_version, STATE_STORE_SCHEMA_VERSION);
  for (const invalid of [0, -10, 1.5, Number.NaN])
    assert.throws(() => openStateStore(path, { busyTimeoutMs: invalid }), RangeError);
  assert.equal(sqliteCode({ errcode: 517 }), 5);
  assert.equal(sqliteCode({ errcode: "5" }), undefined);
});

void test("rejects forward-incompatible and outdated schema versions", (t) => {
  const { path, store } = openTempStore(t);
  for (const bad of [999, 0]) {
    store.db.prepare("UPDATE meta SET schema_version = ? WHERE singleton = 1").run(bad);
    assert.throws(() => openStateStore(path), SchemaVersionError);
    assert.throws(() => openStateReader(path), SchemaVersionError);
  }
});

void test("tx rolls back on throw, preserves SQLite rollback errors, and enforces depth 1", (t) => {
  const { store } = openTempStore(t);
  assert.throws(
    () =>
      store.tx((db) => {
        db.prepare(
          "INSERT INTO provider_runtime_state(provider_key, state_json, updated_at_ms) VALUES (?, ?, ?)",
        ).run("p1", '{"open":true}', 10);
        throw new Error("boom");
      }),
    { message: "boom" },
  );
  assert.equal(getProviderRuntimeState(store, "p1"), undefined);

  store.db.exec(
    "CREATE TRIGGER fail_state_insert BEFORE INSERT ON provider_runtime_state BEGIN SELECT RAISE(ROLLBACK, 'forced rollback'); END",
  );
  assert.throws(() => setProviderRuntimeState(store, "p2", "{}", 20), {
    errcode: 1811,
    message: "forced rollback",
  });
  assert.equal(getProviderRuntimeState(store, "p2"), undefined);

  const isNested = (err: unknown) => err instanceof Error && err.message.includes("Nested");
  assert.throws(() => store.tx(() => store.tx(() => "nested")), isNested);
  assert.throws(() => store.read(() => store.read(() => "nested")), isNested);
});

void test("two separate connections race tryAcquireSlot for maxConcurrent=1 and reap expired leases", (t) => {
  const path = makeTempDbPath(t);
  const connA = openStateStore(path, { busyTimeoutMs: 1000 });
  const connB = openStateStore(path, { busyTimeoutMs: 1000 });
  t.after(() => {
    connA.close();
    connB.close();
  });

  const first = tryAcquireSlot(connA, "pool-1", "owner-a", 1, 1000, 500, '{"task":"a"}');
  const second = tryAcquireSlot(connB, "pool-1", "owner-b", 1, 1000, 500, '{"task":"b"}');
  assert.deepEqual(first, {
    acquired: true,
    poolKey: "pool-1",
    ownerId: "owner-a",
    activeCount: 1,
    expiresAtMs: 1500,
    reaped: 0,
  });
  assert.deepEqual(second, {
    acquired: false,
    poolKey: "pool-1",
    ownerId: "owner-b",
    activeCount: 1,
    reaped: 0,
  });
  assert.equal(countActiveSlots(connB, "pool-1", 1200), 1);

  const reacquired = tryAcquireSlot(connA, "pool-1", "owner-a", 1, 1200, 500);
  assert.equal(reacquired.acquired, true);
  assert.equal(reacquired.activeCount, 1);
  assert.equal(renewSlot(connA, "pool-1", "owner-a", 1300, 500), true);
  assert.equal(countActiveSlots(connB, "pool-1", 1799), 1);
  assert.equal(countActiveSlots(connB, "pool-1", 1800), 0);
  assert.equal(renewSlot(connA, "pool-1", "owner-a", 1800, 500), false);

  assert.deepEqual(tryAcquireSlot(connB, "pool-1", "owner-b", 1, 1800, 500), {
    acquired: true,
    poolKey: "pool-1",
    ownerId: "owner-b",
    activeCount: 1,
    expiresAtMs: 2300,
    reaped: 1,
  });
  assert.equal(releaseSlot(connB, "pool-1", "owner-b"), true);
  assert.equal(releaseSlot(connB, "pool-1", "owner-b"), false);
  assert.equal(countActiveSlots(connA, "pool-1", 1800), 0);
});

void test("BEGIN IMMEDIATE write lock blocks concurrent writers while MVCC reader sees committed state", (t) => {
  const path = makeTempDbPath(t);
  const writerA = openStateStore(path, { busyTimeoutMs: 50 });
  const writerB = openStateStore(path, { busyTimeoutMs: 50 });
  const reader = openStateReader(path, { busyTimeoutMs: 50 });
  t.after(() => {
    reader.close();
    writerB.close();
    writerA.close();
  });

  setProviderRuntimeState(writerA, "alpha", '{"status":"ready"}', 100);
  assert.deepEqual(getProviderRuntimeState(reader, "alpha"), {
    providerKey: "alpha",
    stateJson: '{"status":"ready"}',
    updatedAtMs: 100,
  });

  writerA.db.exec("BEGIN IMMEDIATE");
  try {
    writerA.db
      .prepare(
        "UPDATE provider_runtime_state SET state_json = ?, updated_at_ms = ? WHERE provider_key = ?",
      )
      .run('{"status":"pending"}', 200, "alpha");
    let busyError: unknown;
    try {
      setProviderRuntimeState(writerB, "alpha", '{"status":"conflict"}', 200);
    } catch (error) {
      busyError = error;
    }
    assert.equal(sqliteCode(busyError), 5);
    assert.equal(getProviderRuntimeState(reader, "alpha")?.stateJson, '{"status":"ready"}');
    writerA.db.exec("COMMIT");
  } catch (error) {
    if (writerA.db.isTransaction) writerA.db.exec("ROLLBACK");
    throw error;
  }

  assert.equal(getProviderRuntimeState(reader, "alpha")?.stateJson, '{"status":"pending"}');
  assert.throws(() =>
    reader.db
      .prepare(
        "INSERT INTO provider_runtime_state(provider_key, state_json, updated_at_ms) VALUES (?, ?, ?)",
      )
      .run("beta", "{}", 300),
  );
});

void test("idempotency records, replays, rejects mismatch, replaces expired, and prunes boundedly", (t) => {
  const { store } = openTempStore(t);
  const put = (
    key: string,
    fingerprint: string,
    responseJson: string,
    nowMs: number,
    ttlMs: number,
  ) => recordReceipt(store, { key, fingerprint, responseJson, nowMs, ttlMs });
  assert.equal(lookupReceipt(store, "k1", 100), undefined);
  const recorded = put("k1", "fp-1", '{"ok":1}', 100, 500);
  assert.equal(recorded.status, "recorded");
  assert.deepEqual(lookupReceipt(store, "k1", 599), recorded.receipt);
  assert.equal(lookupReceipt(store, "k1", 600), undefined);

  const replay = put("k1", "fp-1", '{"ok":2}', 200, 500);
  assert.equal(replay.status, "replayed");
  assert.equal(replay.receipt.responseJson, '{"ok":1}');
  assert.throws(() => put("k1", "fp-different", '{"ok":3}', 200, 500), IdempotencyConflictError);

  const replaced = put("k1", "fp-new", '{"ok":4}', 600, 100);
  assert.equal(replaced.status, "recorded");
  assert.equal(replaced.receipt.fingerprint, "fp-new");

  put("k2", "f", "{}", 600, 50);
  put("k3", "f", "{}", 600, 60);
  put("k4", "f", "{}", 600, 500);
  assert.equal(pruneExpiredReceipts(store, 700, 2), 2);
  assert.equal(pruneExpiredReceipts(store, 700, 2), 1);
  assert.equal(lookupReceipt(store, "k4", 700)?.key, "k4");
});

void test("pending_gates CRUD, kind filtering, and bounded TTL reaping", (t) => {
  const { store } = openTempStore(t);
  const put = (gateKey: string, kind: string, payloadJson: string, nowMs: number, ttlMs: number) =>
    upsertGate(store, { gateKey, kind, payloadJson, nowMs, ttlMs });
  const created = put("g1", "review", '{"pr":1}', 100, 200);
  const updated = put("g1", "review", '{"pr":2}', 150, 250);
  assert.equal(updated.createdAtMs, created.createdAtMs);
  assert.equal(updated.updatedAtMs, 150);
  assert.equal(updated.expiresAtMs, 400);
  assert.equal(getGate(store, "g1", 399)?.payloadJson, '{"pr":2}');
  assert.equal(getGate(store, "g1", 400), undefined);
  put("g2", "land", "{}", 100, 50);
  put("g3", "review", "{}", 100, 60);
  assert.deepEqual(
    listGates(store, 120, "review").map((g) => g.gateKey),
    ["g3", "g1"],
  );
  assert.equal(listGates(store, 120).length, 3);
  assert.equal(reapExpiredGates(store, 500, 2), 2);
  assert.equal(reapExpiredGates(store, 500, 2), 1);
  put("g4", "review", "{}", 500, 500);
  assert.equal(deleteGate(store, "g4"), true);
  assert.equal(deleteGate(store, "g4"), false);
});

void test("provider_runtime_state isolates runtime updates across providers", (t) => {
  const { store } = openTempStore(t);
  assert.equal(getProviderRuntimeState(store, "p1"), undefined);
  setProviderRuntimeState(store, "p1", '{"cooldown_until":500}', 100);
  setProviderRuntimeState(store, "p2", '{"cooldown_until":0}', 110);
  setProviderRuntimeState(store, "p1", '{"cooldown_until":900}', 120);
  assert.deepEqual(getProviderRuntimeState(store, "p1"), {
    providerKey: "p1",
    stateJson: '{"cooldown_until":900}',
    updatedAtMs: 120,
  });
  assert.equal(getProviderRuntimeState(store, "p2")?.stateJson, '{"cooldown_until":0}');
});

void test("evidence_outbox enqueues idempotently, claims batches, backs off failures, and marks done", (t) => {
  const { store } = openTempStore(t);
  const first = enqueueEvidence(store, {
    eventKey: "ev-1",
    kind: "decision",
    payloadJson: '{"a":1}',
    nowMs: 100,
  });
  const dup = enqueueEvidence(store, {
    eventKey: "ev-1",
    kind: "decision",
    payloadJson: '{"a":2}',
    nowMs: 150,
  });
  assert.equal(first.inserted, true);
  assert.equal(dup.inserted, false);
  assert.equal(dup.entry.seq, first.entry.seq);
  assert.equal(dup.entry.payloadJson, '{"a":1}');
  enqueueEvidence(store, { eventKey: "ev-2", kind: "usage", payloadJson: "{}", nowMs: 100 });
  enqueueEvidence(store, { eventKey: "ev-3", kind: "usage", payloadJson: "{}", nowMs: 200 });

  const claimed = claimOutboxBatch(store, 150, 1)[0];
  assert.ok(claimed !== undefined);
  assert.equal(claimed.eventKey, "ev-1");
  assert.equal(claimed.status, "claimed");
  assert.equal(claimed.attempts, 1);
  assert.equal(markOutboxFailed(store, claimed.seq, 500, 160, "transient"), true);
  const batch2 = claimOutboxBatch(store, 250, 10);
  assert.deepEqual(
    batch2.map((e) => e.eventKey),
    ["ev-2", "ev-3"],
  );
  for (const entry of batch2) assert.equal(markOutboxDone(store, entry.seq, 260), true);
  assert.equal(claimOutboxBatch(store, 499, 10).length, 0);

  const retried = claimOutboxBatch(store, 500, 10)[0];
  assert.ok(retried !== undefined);
  assert.equal(retried.eventKey, "ev-1");
  assert.equal(retried.attempts, 2);
  assert.equal(retried.lastError, "transient");
  assert.equal(markOutboxDone(store, claimed.seq, 510), true);
  assert.equal(markOutboxDone(store, claimed.seq, 520), false);
  assert.equal(markOutboxFailed(store, claimed.seq, 900, 520, "late"), false);
});

void test("selection_rollup and backlog_events fold deltas idempotently by cursor", (t) => {
  const { store } = openTempStore(t);
  assert.equal(getRollupCursor(store, "selection"), 0);
  const res1 = applySelectionDeltas(
    store,
    "selection",
    [
      { seq: 2, bucketKey: "b1", count: 1, successCount: 0, failureCount: 1, latencyMs: 50 },
      { seq: 1, bucketKey: "b1", count: 2, successCount: 2, failureCount: 0, latencyMs: 30 },
    ],
    100,
  );
  assert.deepEqual(res1, { applied: 2, skipped: 0, cursor: 2 });
  assert.deepEqual(getSelectionRollup(store, "b1"), {
    bucketKey: "b1",
    totalCount: 3,
    successCount: 2,
    failureCount: 1,
    latencySumMs: 80,
    updatedAtMs: 100,
  });
  const replay = applySelectionDeltas(
    store,
    "selection",
    [
      { seq: 1, bucketKey: "b1", count: 9, successCount: 9, failureCount: 0, latencyMs: 99 },
      { seq: 3, bucketKey: "b1", count: 1, successCount: 1, failureCount: 0, latencyMs: 20 },
    ],
    200,
  );
  assert.deepEqual(replay, { applied: 1, skipped: 1, cursor: 3 });
  assert.equal(getSelectionRollup(store, "b1")?.totalCount, 4);
  assert.equal(getSelectionRollup(store, "b1")?.latencySumMs, 100);
  assert.equal(getRollupCursor(store, "selection"), 3);

  const backlog1 = applyBacklogEvents(
    store,
    "backlog",
    [
      { seq: 1, eventKey: "bl-1", kind: "review", delta: 3, payloadJson: "{}", createdAtMs: 10 },
      { seq: 2, eventKey: "bl-2", kind: "review", delta: -1, payloadJson: "{}", createdAtMs: 20 },
      { seq: 3, eventKey: "bl-1", kind: "review", delta: 5, payloadJson: "{}", createdAtMs: 30 },
    ],
    100,
  );
  assert.deepEqual(backlog1, { applied: 2, skipped: 1, cursor: 3 });
  assert.equal(getBacklogBalance(store, "review"), 2);
  assert.equal(getBacklogBalance(store), 2);
  assert.deepEqual(
    listBacklogEvents(store, 0, 10).map((r) => r.eventKey),
    ["bl-1", "bl-2"],
  );
  const backlogReplay = applyBacklogEvents(
    store,
    "backlog",
    [{ seq: 2, eventKey: "bl-2", kind: "review", delta: -9, payloadJson: "{}", createdAtMs: 20 }],
    200,
  );
  assert.deepEqual(backlogReplay, { applied: 0, skipped: 1, cursor: 3 });
  assert.equal(getBacklogBalance(store, "review"), 2);
});
