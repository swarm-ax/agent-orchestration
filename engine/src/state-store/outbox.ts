import {
  assertNonEmptyText,
  assertNonNegativeInt,
  assertPositiveInt,
  readCount,
  readText,
  type StateStore,
} from "./store.ts";

export type OutboxStatus = "pending" | "claimed" | "done";

export type OutboxEntry = {
  readonly seq: number;
  readonly eventKey: string;
  readonly kind: string;
  readonly payloadJson: string;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly nextAttemptAtMs: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly lastError: string | null;
};

export type EnqueueEvidenceInput = {
  readonly eventKey: string;
  readonly kind: string;
  readonly payloadJson: string;
  readonly nowMs: number;
};

export type EnqueueEvidenceResult = {
  readonly inserted: boolean;
  readonly entry: OutboxEntry;
};

function readStatus(value: unknown): OutboxStatus {
  if (value === "pending" || value === "claimed" || value === "done") return value;
  throw new TypeError(`Invalid outbox status: ${String(value)}`);
}

function mapEntry(row: Record<string, unknown>): OutboxEntry {
  return {
    seq: readCount(row.seq, "seq"),
    eventKey: readText(row.event_key, "event_key"),
    kind: readText(row.kind, "kind"),
    payloadJson: readText(row.payload_json, "payload_json"),
    status: readStatus(row.status),
    attempts: readCount(row.attempts, "attempts"),
    nextAttemptAtMs: readCount(row.next_attempt_at_ms, "next_attempt_at_ms"),
    createdAtMs: readCount(row.created_at_ms, "created_at_ms"),
    updatedAtMs: readCount(row.updated_at_ms, "updated_at_ms"),
    lastError: row.last_error === null ? null : readText(row.last_error, "last_error"),
  };
}

export function enqueueEvidence(
  store: StateStore,
  input: EnqueueEvidenceInput,
): EnqueueEvidenceResult {
  const eventKey = assertNonEmptyText(input.eventKey, "eventKey");
  const kind = assertNonEmptyText(input.kind, "kind");
  const nowMs = assertNonNegativeInt(input.nowMs, "nowMs");
  return store.tx((db) => {
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO evidence_outbox(
           event_key, kind, payload_json, status, attempts,
           next_attempt_at_ms, created_at_ms, updated_at_ms, last_error
         ) VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, NULL)`,
      )
      .run(eventKey, kind, input.payloadJson, nowMs, nowMs, nowMs);
    const row = db
      .prepare(
        `SELECT seq, event_key, kind, payload_json, status, attempts,
                next_attempt_at_ms, created_at_ms, updated_at_ms, last_error
         FROM evidence_outbox WHERE event_key = ?`,
      )
      .get(eventKey);
    if (row === undefined) throw new Error(`Outbox entry "${eventKey}" missing after enqueue`);
    return { inserted: Number(result.changes) > 0, entry: mapEntry(row) };
  });
}

export function claimOutboxBatch(store: StateStore, nowMs: number, limit: number): OutboxEntry[] {
  assertNonNegativeInt(nowMs, "nowMs");
  assertPositiveInt(limit, "limit");
  return store.tx((db) => {
    const rows = db
      .prepare(
        `SELECT seq FROM evidence_outbox
         WHERE status = 'pending' AND next_attempt_at_ms <= ?
         ORDER BY next_attempt_at_ms ASC, seq ASC
         LIMIT ?`,
      )
      .all(nowMs, limit);
    if (rows.length === 0) return [];
    const seqs = rows.map((row) => readCount(row.seq, "seq"));
    const placeholders = seqs.map(() => "?").join(",");
    db.prepare(
      `UPDATE evidence_outbox
       SET status = 'claimed', attempts = attempts + 1, updated_at_ms = ?
       WHERE seq IN (${placeholders})`,
    ).run(nowMs, ...seqs);
    return db
      .prepare(
        `SELECT seq, event_key, kind, payload_json, status, attempts,
                next_attempt_at_ms, created_at_ms, updated_at_ms, last_error
         FROM evidence_outbox
         WHERE seq IN (${placeholders})
         ORDER BY seq ASC`,
      )
      .all(...seqs)
      .map((row) => mapEntry(row));
  });
}

export function markOutboxDone(store: StateStore, seq: number, nowMs: number): boolean {
  assertPositiveInt(seq, "seq");
  assertNonNegativeInt(nowMs, "nowMs");
  return store.tx((db) => {
    const result = db
      .prepare(
        "UPDATE evidence_outbox SET status = 'done', updated_at_ms = ?, last_error = NULL WHERE seq = ? AND status != 'done'",
      )
      .run(nowMs, seq);
    return Number(result.changes) > 0;
  });
}

export function markOutboxFailed(
  store: StateStore,
  seq: number,
  nextAttemptAtMs: number,
  nowMs: number,
  errorMessage?: string,
): boolean {
  assertPositiveInt(seq, "seq");
  assertNonNegativeInt(nextAttemptAtMs, "nextAttemptAtMs");
  assertNonNegativeInt(nowMs, "nowMs");
  return store.tx((db) => {
    const result = db
      .prepare(
        "UPDATE evidence_outbox SET status = 'pending', next_attempt_at_ms = ?, updated_at_ms = ?, last_error = ? WHERE seq = ? AND status != 'done'",
      )
      .run(nextAttemptAtMs, nowMs, errorMessage ?? null, seq);
    return Number(result.changes) > 0;
  });
}
