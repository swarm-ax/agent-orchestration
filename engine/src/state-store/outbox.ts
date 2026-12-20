import { randomUUID } from "node:crypto";

import {
  assertNonEmptyText,
  assertNonNegativeInt,
  assertPositiveInt,
  assertSafeAdd,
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
  readonly claimToken: string | null;
  readonly leaseExpiresAtMs: number | null;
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

const OUTBOX_COLUMNS = `seq, event_key, kind, payload_json, status, attempts,
  next_attempt_at_ms, claim_token, lease_expires_at_ms, created_at_ms, updated_at_ms, last_error`;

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
    claimToken: row.claim_token === null ? null : readText(row.claim_token, "claim_token"),
    leaseExpiresAtMs:
      row.lease_expires_at_ms === null
        ? null
        : readCount(row.lease_expires_at_ms, "lease_expires_at_ms"),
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
           next_attempt_at_ms, claim_token, lease_expires_at_ms,
           created_at_ms, updated_at_ms, last_error
         ) VALUES (?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?, NULL)`,
      )
      .run(eventKey, kind, input.payloadJson, nowMs, nowMs, nowMs);
    const row = db
      .prepare(`SELECT ${OUTBOX_COLUMNS} FROM evidence_outbox WHERE event_key = ?`)
      .get(eventKey);
    if (row === undefined) throw new Error(`Outbox entry "${eventKey}" missing after enqueue`);
    return { inserted: Number(result.changes) > 0, entry: mapEntry(row) };
  });
}

export function claimOutboxBatch(
  store: StateStore,
  nowMs: number,
  limit: number,
  claimLeaseMs: number,
): OutboxEntry[] {
  assertNonNegativeInt(nowMs, "nowMs");
  assertPositiveInt(limit, "limit");
  assertPositiveInt(claimLeaseMs, "claimLeaseMs");
  const leaseExpiresAtMs = assertSafeAdd(nowMs, claimLeaseMs, "leaseExpiresAtMs");

  return store.tx((db) => {
    const rows = db
      .prepare(
        `SELECT ${OUTBOX_COLUMNS} FROM evidence_outbox
         WHERE (status = 'pending' AND next_attempt_at_ms <= ?)
            OR (status = 'claimed' AND lease_expires_at_ms <= ?)
         ORDER BY CASE WHEN status = 'pending' THEN next_attempt_at_ms ELSE lease_expires_at_ms END ASC,
                  seq ASC
         LIMIT ?`,
      )
      .all(nowMs, nowMs, limit);
    if (rows.length === 0) return [];
    const update = db.prepare(
      `UPDATE evidence_outbox
       SET status = 'claimed',
           attempts = attempts + 1,
           claim_token = ?,
           lease_expires_at_ms = ?,
           updated_at_ms = ?
       WHERE seq = ?`,
    );
    const claimed: OutboxEntry[] = [];
    for (const row of rows) {
      const entry = mapEntry(row);
      const claimToken = randomUUID();
      update.run(claimToken, leaseExpiresAtMs, nowMs, entry.seq);
      claimed.push({
        ...entry,
        status: "claimed",
        attempts: entry.attempts + 1,
        claimToken,
        leaseExpiresAtMs,
        updatedAtMs: nowMs,
      });
    }
    return claimed.toSorted((left, right) => left.seq - right.seq);
  });
}

export function markOutboxDone(
  store: StateStore,
  seq: number,
  claimToken: string,
  nowMs: number,
): boolean {
  assertPositiveInt(seq, "seq");
  assertNonEmptyText(claimToken, "claimToken");
  assertNonNegativeInt(nowMs, "nowMs");
  return store.tx((db) => {
    const result = db
      .prepare(
        `UPDATE evidence_outbox
         SET status = 'done',
             claim_token = NULL,
             lease_expires_at_ms = NULL,
             updated_at_ms = ?,
             last_error = NULL
         WHERE seq = ? AND status = 'claimed' AND claim_token = ?`,
      )
      .run(nowMs, seq, claimToken);
    return Number(result.changes) > 0;
  });
}

export function markOutboxFailed(
  store: StateStore,
  seq: number,
  claimToken: string,
  nextAttemptAtMs: number,
  nowMs: number,
  errorMessage?: string,
): boolean {
  assertPositiveInt(seq, "seq");
  assertNonEmptyText(claimToken, "claimToken");
  assertNonNegativeInt(nextAttemptAtMs, "nextAttemptAtMs");
  assertNonNegativeInt(nowMs, "nowMs");
  return store.tx((db) => {
    const result = db
      .prepare(
        `UPDATE evidence_outbox
         SET status = 'pending',
             claim_token = NULL,
             lease_expires_at_ms = NULL,
             next_attempt_at_ms = ?,
             updated_at_ms = ?,
             last_error = ?
         WHERE seq = ? AND status = 'claimed' AND claim_token = ?`,
      )
      .run(nextAttemptAtMs, nowMs, errorMessage ?? null, seq, claimToken);
    return Number(result.changes) > 0;
  });
}
