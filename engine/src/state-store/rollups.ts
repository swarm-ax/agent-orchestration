import type { DatabaseSync } from "node:sqlite";

import {
  assertNonEmptyText,
  assertNonNegativeInt,
  assertPositiveInt,
  assertSafeAdd,
  readCount,
  readInt,
  readText,
  type StateReader,
  type StateStore,
} from "./store.ts";

export type SelectionDelta = {
  readonly seq: number;
  readonly bucketKey: string;
  readonly count: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly latencyMs: number;
};

export type SelectionRollupRow = {
  readonly bucketKey: string;
  readonly totalCount: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly latencySumMs: number;
  readonly updatedAtMs: number;
};

export type BacklogEventInput = {
  readonly seq: number;
  readonly eventKey: string;
  readonly kind: string;
  readonly delta: number;
  readonly payloadJson: string;
  readonly createdAtMs: number;
};

export type BacklogEventRow = BacklogEventInput & {
  readonly stream: string;
};

export type ApplyRollupResult = {
  readonly applied: number;
  readonly skipped: number;
  readonly cursor: number;
};

function readCursorInTx(db: DatabaseSync, streamName: string): number {
  const row = db
    .prepare("SELECT last_seq FROM rollup_cursors WHERE stream_name = ?")
    .get(streamName);
  return row === undefined ? 0 : readCount(row.last_seq, "last_seq");
}

function writeCursorInTx(
  db: DatabaseSync,
  streamName: string,
  lastSeq: number,
  nowMs: number,
): void {
  db.prepare(
    `INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms)
     VALUES (?, ?, ?)
     ON CONFLICT(stream_name) DO UPDATE SET
       last_seq = excluded.last_seq,
       updated_at_ms = excluded.updated_at_ms`,
  ).run(streamName, lastSeq, nowMs);
}

function readBigIntSum(
  db: DatabaseSync,
  sql: string,
  params: readonly string[],
  name: string,
): number {
  const stmt = db.prepare(sql);
  stmt.setReadBigInts(true);
  const raw = stmt.get(...params)?.total ?? 0n;
  if (typeof raw !== "bigint") throw new RangeError(`Unsafe ${name} aggregate`);
  if (raw > BigInt(Number.MAX_SAFE_INTEGER) || raw < BigInt(Number.MIN_SAFE_INTEGER))
    throw new RangeError(`${name} overflows safe integer`);
  return Number(raw);
}

function readBalanceInTx(db: DatabaseSync, streamName?: string, kind?: string): number {
  if (streamName !== undefined && kind !== undefined)
    return readBigIntSum(
      db,
      "SELECT COALESCE(SUM(delta), 0) AS total FROM backlog_events WHERE stream = ? AND kind = ?",
      [streamName, kind],
      "backlog balance",
    );
  if (streamName !== undefined)
    return readBigIntSum(
      db,
      "SELECT COALESCE(SUM(delta), 0) AS total FROM backlog_events WHERE stream = ?",
      [streamName],
      "backlog balance",
    );
  if (kind !== undefined)
    return readBigIntSum(
      db,
      "SELECT COALESCE(SUM(delta), 0) AS total FROM backlog_events WHERE kind = ?",
      [kind],
      "backlog balance",
    );
  return readBigIntSum(
    db,
    "SELECT COALESCE(SUM(delta), 0) AS total FROM backlog_events",
    [],
    "backlog balance",
  );
}

export function getRollupCursor(store: StateReader | StateStore, streamName: string): number {
  assertNonEmptyText(streamName, "streamName");
  return store.read((db) => readCursorInTx(db, streamName));
}

export function applySelectionDeltas(
  store: StateStore,
  streamName: string,
  deltas: readonly SelectionDelta[],
  nowMs: number,
): ApplyRollupResult {
  assertNonEmptyText(streamName, "streamName");
  assertNonNegativeInt(nowMs, "nowMs");
  const ordered = deltas.toSorted((left, right) => left.seq - right.seq);
  return store.tx((db) => {
    const startCursor = readCursorInTx(db, streamName);
    let cursor = startCursor;
    let applied = 0;
    let skipped = 0;
    const select = db.prepare(
      `SELECT total_count, success_count, failure_count, latency_sum_ms
       FROM selection_rollup WHERE bucket_key = ?`,
    );
    const upsert = db.prepare(
      `INSERT INTO selection_rollup(
         bucket_key, total_count, success_count, failure_count, latency_sum_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         total_count = excluded.total_count,
         success_count = excluded.success_count,
         failure_count = excluded.failure_count,
         latency_sum_ms = excluded.latency_sum_ms,
         updated_at_ms = excluded.updated_at_ms`,
    );
    for (const delta of ordered) {
      assertPositiveInt(delta.seq, "delta.seq");
      assertNonEmptyText(delta.bucketKey, "delta.bucketKey");
      assertNonNegativeInt(delta.count, "delta.count");
      assertNonNegativeInt(delta.successCount, "delta.successCount");
      assertNonNegativeInt(delta.failureCount, "delta.failureCount");
      assertNonNegativeInt(delta.latencyMs, "delta.latencyMs");
      if (delta.seq <= cursor) {
        skipped++;
        continue;
      }
      const existing = select.get(delta.bucketKey);
      const totalCount = assertSafeAdd(
        existing === undefined ? 0 : readCount(existing.total_count, "total_count"),
        delta.count,
        "selection_rollup.total_count",
      );
      const successCount = assertSafeAdd(
        existing === undefined ? 0 : readCount(existing.success_count, "success_count"),
        delta.successCount,
        "selection_rollup.success_count",
      );
      const failureCount = assertSafeAdd(
        existing === undefined ? 0 : readCount(existing.failure_count, "failure_count"),
        delta.failureCount,
        "selection_rollup.failure_count",
      );
      const latencySumMs = assertSafeAdd(
        existing === undefined ? 0 : readCount(existing.latency_sum_ms, "latency_sum_ms"),
        delta.latencyMs,
        "selection_rollup.latency_sum_ms",
      );
      upsert.run(delta.bucketKey, totalCount, successCount, failureCount, latencySumMs, nowMs);
      cursor = delta.seq;
      applied++;
    }
    if (cursor !== startCursor) writeCursorInTx(db, streamName, cursor, nowMs);
    return { applied, skipped, cursor };
  });
}

export function getSelectionRollup(
  store: StateReader | StateStore,
  bucketKey: string,
): SelectionRollupRow | undefined {
  assertNonEmptyText(bucketKey, "bucketKey");
  return store.read((db) => {
    const row = db
      .prepare(
        `SELECT bucket_key, total_count, success_count, failure_count, latency_sum_ms, updated_at_ms
         FROM selection_rollup WHERE bucket_key = ?`,
      )
      .get(bucketKey);
    if (row === undefined) return undefined;
    return {
      bucketKey: readText(row.bucket_key, "bucket_key"),
      totalCount: readCount(row.total_count, "total_count"),
      successCount: readCount(row.success_count, "success_count"),
      failureCount: readCount(row.failure_count, "failure_count"),
      latencySumMs: readCount(row.latency_sum_ms, "latency_sum_ms"),
      updatedAtMs: readCount(row.updated_at_ms, "updated_at_ms"),
    };
  });
}

export function applyBacklogEvents(
  store: StateStore,
  streamName: string,
  events: readonly BacklogEventInput[],
  nowMs: number,
): ApplyRollupResult {
  assertNonEmptyText(streamName, "streamName");
  assertNonNegativeInt(nowMs, "nowMs");
  const ordered = events.toSorted((left, right) => left.seq - right.seq);
  return store.tx((db) => {
    const startCursor = readCursorInTx(db, streamName);
    let cursor = startCursor;
    let applied = 0;
    let skipped = 0;
    let streamTotal = readBalanceInTx(db, streamName);
    let globalTotal = readBalanceInTx(db);
    const streamKindTotals = new Map<string, number>();
    const globalKindTotals = new Map<string, number>();
    const hasEventKey = db.prepare(
      "SELECT 1 AS found FROM backlog_events WHERE stream = ? AND event_key = ?",
    );
    const insert = db.prepare(
      `INSERT INTO backlog_events(stream, seq, event_key, kind, delta, payload_json, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const event of ordered) {
      assertPositiveInt(event.seq, "event.seq");
      assertNonEmptyText(event.eventKey, "event.eventKey");
      assertNonEmptyText(event.kind, "event.kind");
      if (!Number.isSafeInteger(event.delta))
        throw new RangeError("event.delta must be a safe integer");
      assertNonNegativeInt(event.createdAtMs, "event.createdAtMs");
      if (event.seq <= cursor) {
        skipped++;
        continue;
      }
      if (hasEventKey.get(streamName, event.eventKey) !== undefined) {
        skipped++;
        cursor = event.seq;
        continue;
      }
      const nextStreamTotal = assertSafeAdd(streamTotal, event.delta, "backlog stream balance");
      const nextGlobalTotal = assertSafeAdd(globalTotal, event.delta, "backlog global balance");
      const prevStreamKind =
        streamKindTotals.get(event.kind) ?? readBalanceInTx(db, streamName, event.kind);
      const nextStreamKind = assertSafeAdd(prevStreamKind, event.delta, "backlog kind balance");
      const prevGlobalKind =
        globalKindTotals.get(event.kind) ?? readBalanceInTx(db, undefined, event.kind);
      const nextGlobalKind = assertSafeAdd(
        prevGlobalKind,
        event.delta,
        "backlog global kind balance",
      );
      insert.run(
        streamName,
        event.seq,
        event.eventKey,
        event.kind,
        event.delta,
        event.payloadJson,
        event.createdAtMs,
      );
      streamTotal = nextStreamTotal;
      globalTotal = nextGlobalTotal;
      streamKindTotals.set(event.kind, nextStreamKind);
      globalKindTotals.set(event.kind, nextGlobalKind);
      applied++;
      cursor = event.seq;
    }
    if (cursor !== startCursor) writeCursorInTx(db, streamName, cursor, nowMs);
    return { applied, skipped, cursor };
  });
}

export function getBacklogBalance(
  store: StateReader | StateStore,
  streamName?: string,
  kind?: string,
): number {
  const checkedStream =
    streamName === undefined ? undefined : assertNonEmptyText(streamName, "streamName");
  const checkedKind = kind === undefined ? undefined : assertNonEmptyText(kind, "kind");
  return store.read((db) => readBalanceInTx(db, checkedStream, checkedKind));
}

export function listBacklogEvents(
  store: StateReader | StateStore,
  streamName: string,
  afterSeq: number,
  limit: number,
): BacklogEventRow[] {
  assertNonEmptyText(streamName, "streamName");
  assertNonNegativeInt(afterSeq, "afterSeq");
  assertPositiveInt(limit, "limit");
  return store.read((db) =>
    db
      .prepare(
        `SELECT stream, seq, event_key, kind, delta, payload_json, created_at_ms
         FROM backlog_events WHERE stream = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(streamName, afterSeq, limit)
      .map((row) => ({
        stream: readText(row.stream, "stream"),
        seq: readCount(row.seq, "seq"),
        eventKey: readText(row.event_key, "event_key"),
        kind: readText(row.kind, "kind"),
        delta: readInt(row.delta, "delta"),
        payloadJson: readText(row.payload_json, "payload_json"),
        createdAtMs: readCount(row.created_at_ms, "created_at_ms"),
      })),
  );
}
