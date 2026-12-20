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
  const maxTimeout = openStateStore(path, { busyTimeoutMs: 0x7fffffff });
  maxTimeout.close();
  for (const invalid of [0, -10, 1.5, Number.NaN, 0x80000000])
    assert.throws(() => openStateStore(path, { busyTimeoutMs: invalid }), RangeError);
  assert.equal(sqliteCode({ errcode: 517 }), 5);
  assert.equal(sqliteCode({ errcode: "5" }), undefined);
});

void test("rejects bad schema versions and deleted meta row on existing database", (t) => {
  const { path, store } = openTempStore(t);
  for (const bad of [999, 0]) {
    store.db.prepare("UPDATE meta SET schema_version = ? WHERE singleton = 1").run(bad);
    assert.throws(() => openStateStore(path), SchemaVersionError);
    assert.throws(() => openStateReader(path), SchemaVersionError);
  }
  store.db.exec("DELETE FROM meta");
  assert.throws(
    () => openStateStore(path),
    (err: unknown) => err instanceof Error && err.message.includes("metadata row is missing"),
  );
  assert.throws(() => openStateReader(path));

  const wildcardPath = makeTempDbPath(t);
  const raw = openStateStore(wildcardPath);
  raw.db.exec(
    "DELETE FROM meta; DROP TABLE idempotency_receipts; DROP TABLE pending_gates; DROP TABLE active_slots; DROP TABLE provider_runtime_state; DROP TABLE evidence_outbox; DROP TABLE selection_rollup; DROP TABLE backlog_events; DROP TABLE rollup_cursors; CREATE TABLE sqliteXuser(id INTEGER)",
  );
  raw.close();
  assert.throws(
    () => openStateStore(wildcardPath),
    (err: unknown) => err instanceof Error && err.message.includes("sqliteXuser"),
  );
});

void test("tx rolls back errors, ignores throwing ROLLBACK, rejects async callbacks, and enforces depth 1", (t) => {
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

  const originalExec = store.db.exec.bind(store.db);
  store.db.exec = (sql: string): void => {
    if (sql === "ROLLBACK") throw new Error("rollback failed");
    originalExec(sql);
  };
  try {
    assert.throws(
      () =>
        store.tx(() => {
          throw new Error("primary failure");
        }),
      { message: "primary failure" },
    );
  } finally {
    store.db.exec = originalExec;
    if (store.db.isTransaction) originalExec("ROLLBACK");
  }

  assert.throws(
    () =>
      store.tx(async (db) => {
        db.prepare(
          "INSERT INTO provider_runtime_state(provider_key, state_json, updated_at_ms) VALUES (?, ?, ?)",
        ).run("async-p", "{}", 15);
        await Promise.resolve();
      }),
    TypeError,
  );
  assert.equal(getProviderRuntimeState(store, "async-p"), undefined);
  assert.throws(() => store.read(async () => Promise.resolve(1)), TypeError);
  assert.throws(
    () =>
      store.tx((db) => {
        db.prepare(
          "INSERT INTO provider_runtime_state(provider_key, state_json, updated_at_ms) VALUES (?, ?, ?)",
        ).run("fn-thenable", "{}", 16);
        const prop = "th" + "en";
        return Object.defineProperty(() => undefined, prop, { value: () => undefined });
      }),
    TypeError,
  );
  assert.equal(getProviderRuntimeState(store, "fn-thenable"), undefined);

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

void test("serial cross-connection slot exclusion, TTL reap, and leaseId fencing", (t) => {
  const path = makeTempDbPath(t);
  const connA = openStateStore(path, { busyTimeoutMs: 1000 });
  const connB = openStateStore(path, { busyTimeoutMs: 1000 });
  t.after(() => {
    connA.close();
    connB.close();
  });

  const first = tryAcquireSlot(connA, "pool-1", "owner-a", 1, 1000, 500, '{"task":"a"}');
  assert.equal(first.acquired, true);
  assert.equal(first.activeCount, 1);
  assert.equal(first.expiresAtMs, 1500);
  assert.equal(first.reaped, 0);

  assert.deepEqual(tryAcquireSlot(connB, "pool-1", "owner-b", 1, 1000, 500, '{"task":"b"}'), {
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
  assert.notEqual(reacquired.leaseId, first.leaseId);
  assert.equal(renewSlot(connA, "pool-1", "owner-a", first.leaseId, 1300, 500), false);
  assert.equal(releaseSlot(connA, "pool-1", "owner-a", first.leaseId), false);
  assert.equal(renewSlot(connA, "pool-1", "owner-a", reacquired.leaseId, 1300, 500), true);
  assert.equal(countActiveSlots(connB, "pool-1", 1799), 1);
  assert.equal(countActiveSlots(connB, "pool-1", 1800), 0);
  assert.equal(renewSlot(connA, "pool-1", "owner-a", reacquired.leaseId, 1800, 500), false);

  const afterExpiry = tryAcquireSlot(connB, "pool-1", "owner-a", 1, 1800, 500);
  assert.equal(afterExpiry.acquired, true);
  assert.equal(afterExpiry.reaped, 1);
  assert.equal(releaseSlot(connA, "pool-1", "owner-a", reacquired.leaseId), false);
  assert.equal(countActiveSlots(connA, "pool-1", 1800), 1);
  assert.equal(releaseSlot(connB, "pool-1", "owner-a", afterExpiry.leaseId), true);
  assert.equal(releaseSlot(connB, "pool-1", "owner-a", afterExpiry.leaseId), false);
});

void test("BEGIN IMMEDIATE blocks writers without wedging connection; MVCC reader sees committed state", (t) => {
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
  assert.equal(getProviderRuntimeState(reader, "alpha")?.stateJson, '{"status":"ready"}');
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

  setProviderRuntimeState(writerB, "alpha", '{"status":"recovered"}', 250);
  assert.equal(getProviderRuntimeState(reader, "alpha")?.stateJson, '{"status":"recovered"}');
  assert.throws(() =>
    reader.db
      .prepare(
        "INSERT INTO provider_runtime_state(provider_key, state_json, updated_at_ms) VALUES (?, ?, ?)",
      )
      .run("beta", "{}", 300),
  );
});

void test("idempotency replays, rejects mismatch, replaces expired, and prunes deterministically", (t) => {
  const { store } = openTempStore(t);
  const put = (key: string, fp: string, res: string, nowMs: number, ttlMs: number) =>
    recordReceipt(store, { key, fingerprint: fp, responseJson: res, nowMs, ttlMs });
  assert.equal(lookupReceipt(store, "k1", 100), undefined);
  const recorded = put("k1", "fp-1", '{"ok":1}', 100, 500);
  assert.equal(recorded.status, "recorded");
  assert.deepEqual(lookupReceipt(store, "k1", 599), recorded.receipt);
  assert.equal(lookupReceipt(store, "k1", 600), undefined);
  assert.equal(put("k1", "fp-1", '{"ok":2}', 200, 500).status, "replayed");
  assert.throws(() => put("k1", "fp-other", '{"ok":3}', 200, 500), IdempotencyConflictError);
  assert.equal(put("k1", "fp-new", '{"ok":4}', 600, 100).receipt.fingerprint, "fp-new");

  put("k-c", "f", "{}", 600, 50);
  put("k-a", "f", "{}", 600, 50);
  put("k-b", "f", "{}", 600, 50);
  assert.equal(pruneExpiredReceipts(store, 700, 2), 2);
  assert.equal(lookupReceipt(store, "k-c", 649)?.key, "k-c");
  assert.equal(lookupReceipt(store, "k-a", 649), undefined);
  assert.equal(lookupReceipt(store, "k-b", 649), undefined);
});

void test("pending_gates CRUD, kind filtering, TTL reap, and provider_runtime_state validation", (t) => {
  const { store } = openTempStore(t);
  const put = (gateKey: string, kind: string, payloadJson: string, nowMs: number, ttlMs: number) =>
    upsertGate(store, { gateKey, kind, payloadJson, nowMs, ttlMs });
  const created = put("g1", "review", '{"pr":1}', 100, 200);
  const updated = put("g1", "review", '{"pr":2}', 150, 250);
  assert.equal(updated.createdAtMs, created.createdAtMs);
  assert.equal(getGate(store, "g1", 399)?.payloadJson, '{"pr":2}');
  assert.equal(getGate(store, "g1", 400), undefined);
  put("g2", "land", "{}", 100, 50);
  put("g3", "review", "{}", 100, 60);
  assert.deepEqual(
    listGates(store, 120, "review").map((g) => g.gateKey),
    ["g3", "g1"],
  );
  assert.equal(reapExpiredGates(store, 500, 2), 2);
  assert.equal(reapExpiredGates(store, 500, 2), 1);
  put("g4", "review", "{}", 500, 500);
  assert.equal(deleteGate(store, "g4"), true);
  assert.equal(deleteGate(store, "g4"), false);

  setProviderRuntimeState(store, "p1", '{"cooldown_until":500}', 100);
  setProviderRuntimeState(store, "p2", '{"cooldown_until":0}', 110);
  assert.throws(() => setProviderRuntimeState(store, "p1", "{malformed", 120), SyntaxError);
  assert.equal(getProviderRuntimeState(store, "p1")?.stateJson, '{"cooldown_until":500}');
  assert.equal(getProviderRuntimeState(store, "p2")?.stateJson, '{"cooldown_until":0}');
});

void test("outbox supports idempotent enqueue, lease reclaim, claimToken fencing, and >1000-row batches", (t) => {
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
  assert.equal(markOutboxDone(store, first.entry.seq, "any-token", 150), false);

  const claim1 = claimOutboxBatch(store, 150, 1, 100)[0];
  assert.ok(claim1 !== undefined && claim1.claimToken !== null);
  assert.equal(claim1.leaseExpiresAtMs, 250);
  assert.equal(claimOutboxBatch(store, 249, 10, 100).length, 0);

  const reclaimed = claimOutboxBatch(store, 250, 10, 100)[0];
  assert.ok(reclaimed !== undefined && reclaimed.claimToken !== null);
  assert.equal(reclaimed.eventKey, "ev-1");
  assert.equal(reclaimed.attempts, 2);
  assert.notEqual(reclaimed.claimToken, claim1.claimToken);
  assert.equal(markOutboxDone(store, reclaimed.seq, claim1.claimToken, 260), false);
  assert.equal(markOutboxFailed(store, reclaimed.seq, claim1.claimToken, 400, 260, "stale"), false);

  assert.equal(
    markOutboxFailed(store, reclaimed.seq, reclaimed.claimToken, 500, 260, "retry"),
    true,
  );
  assert.equal(markOutboxDone(store, reclaimed.seq, reclaimed.claimToken, 270), false);
  const retry = claimOutboxBatch(store, 500, 10, 100)[0];
  assert.ok(retry !== undefined && retry.claimToken !== null);
  assert.equal(retry.attempts, 3);
  assert.equal(retry.lastError, "retry");
  assert.equal(markOutboxDone(store, retry.seq, retry.claimToken, 510), true);
  assert.equal(markOutboxDone(store, retry.seq, retry.claimToken, 520), false);

  store.tx((db) => {
    const stmt = db.prepare(
      `INSERT INTO evidence_outbox(event_key, kind, payload_json, status, attempts,
         next_attempt_at_ms, claim_token, lease_expires_at_ms, created_at_ms, updated_at_ms, last_error)
       VALUES (?, 'bulk', '{}', 'pending', 0, 600, NULL, NULL, 600, 600, NULL)`,
    );
    for (let i = 0; i < 1050; i++) stmt.run(`bulk-${i}`);
  });
  assert.equal(claimOutboxBatch(store, 600, 1100, 500).length, 1050);

  const orderedPath = makeTempDbPath(t);
  const orderedStore = openStateStore(orderedPath);
  t.after(() => orderedStore.close());
  orderedStore.tx((db) => {
    const stmt = db.prepare(
      `INSERT INTO evidence_outbox(event_key, kind, payload_json, status, attempts,
         next_attempt_at_ms, claim_token, lease_expires_at_ms, created_at_ms, updated_at_ms, last_error)
       VALUES (?, 'order', '{}', 'pending', 0, ?, NULL, NULL, 0, 0, NULL)`,
    );
    stmt.run("ord-1", 10);
    stmt.run("ord-2", 0);
  });
  assert.deepEqual(
    claimOutboxBatch(orderedStore, 20, 2, 100).map((entry) => entry.seq),
    [1, 2],
  );
});

void test("rollups reject safe-integer overflow without advancing cursor and isolate backlog streams", (t) => {
  const { store } = openTempStore(t);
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
  assert.equal(getSelectionRollup(store, "b1")?.totalCount, 3);
  assert.throws(
    () =>
      applySelectionDeltas(
        store,
        "selection",
        [
          {
            seq: 3,
            bucketKey: "b2",
            count: Number.MAX_SAFE_INTEGER,
            successCount: 0,
            failureCount: 0,
            latencyMs: 0,
          },
          { seq: 4, bucketKey: "b2", count: 1, successCount: 0, failureCount: 0, latencyMs: 0 },
        ],
        200,
      ),
    RangeError,
  );
  assert.equal(getSelectionRollup(store, "b2"), undefined);
  assert.equal(getRollupCursor(store, "selection"), 2);

  assert.deepEqual(
    applyBacklogEvents(
      store,
      "stream-a",
      [
        {
          seq: 1,
          eventKey: "shared-key",
          kind: "review",
          delta: 3,
          payloadJson: "{}",
          createdAtMs: 10,
        },
        { seq: 2, eventKey: "a-2", kind: "review", delta: -1, payloadJson: "{}", createdAtMs: 20 },
      ],
      100,
    ),
    { applied: 2, skipped: 0, cursor: 2 },
  );
  assert.deepEqual(
    applyBacklogEvents(
      store,
      "stream-b",
      [
        {
          seq: 1,
          eventKey: "shared-key",
          kind: "review",
          delta: 5,
          payloadJson: "{}",
          createdAtMs: 30,
        },
      ],
      110,
    ),
    { applied: 1, skipped: 0, cursor: 1 },
  );
  assert.equal(getBacklogBalance(store, "stream-a", "review"), 2);
  assert.equal(getBacklogBalance(store, "stream-b", "review"), 5);
  assert.equal(getBacklogBalance(store), 7);
  assert.deepEqual(
    listBacklogEvents(store, "stream-a", 0, 10).map((r) => r.eventKey),
    ["shared-key", "a-2"],
  );
  assert.throws(
    () =>
      applyBacklogEvents(
        store,
        "stream-c",
        [
          {
            seq: 1,
            eventKey: "max",
            kind: "land",
            delta: Number.MAX_SAFE_INTEGER,
            payloadJson: "{}",
            createdAtMs: 1,
          },
          { seq: 2, eventKey: "plus1", kind: "land", delta: 1, payloadJson: "{}", createdAtMs: 2 },
        ],
        120,
      ),
    RangeError,
  );
  assert.equal(getBacklogBalance(store, "stream-c"), 0);
  assert.equal(getRollupCursor(store, "stream-c"), 0);

  const { store: altStore } = openTempStore(t);
  altStore.db.exec("CREATE INDEX tmp_stream_delta ON backlog_events(stream, delta)");
  const alternating = Array.from({ length: 2050 }, (_, index) => ({
    seq: index + 1,
    eventKey: `alt-${index}`,
    kind: `k-${index}`,
    delta: index % 2 === 0 ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER,
    payloadJson: "{}",
    createdAtMs: index,
  }));
  assert.deepEqual(applyBacklogEvents(altStore, "s", alternating, 500), {
    applied: 2050,
    skipped: 0,
    cursor: 2050,
  });
  assert.equal(getBacklogBalance(altStore, "s"), 0);
  assert.deepEqual(
    applyBacklogEvents(
      altStore,
      "s",
      [
        {
          seq: 2051,
          eventKey: "alt-after",
          kind: "k-after",
          delta: 1,
          payloadJson: "{}",
          createdAtMs: 2051,
        },
      ],
      501,
    ),
    { applied: 1, skipped: 0, cursor: 2051 },
  );
  assert.equal(getBacklogBalance(altStore, "s"), 1);
});
