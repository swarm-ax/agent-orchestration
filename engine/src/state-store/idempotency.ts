import {
  assertNonEmptyText,
  assertNonNegativeInt,
  assertPositiveInt,
  readCount,
  readText,
  type StateReader,
  type StateStore,
} from "./store.ts";

export type IdempotencyReceipt = {
  readonly key: string;
  readonly fingerprint: string;
  readonly responseJson: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
};

export type RecordReceiptInput = {
  readonly key: string;
  readonly fingerprint: string;
  readonly responseJson: string;
  readonly nowMs: number;
  readonly ttlMs: number;
};

export type RecordReceiptResult = {
  readonly status: "recorded" | "replayed";
  readonly receipt: IdempotencyReceipt;
};

export class IdempotencyConflictError extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`Idempotency key "${key}" was already recorded with a different fingerprint`);
    this.name = "IdempotencyConflictError";
    this.key = key;
  }
}

function mapReceipt(row: Record<string, unknown>): IdempotencyReceipt {
  return {
    key: readText(row.idempotency_key, "idempotency_key"),
    fingerprint: readText(row.fingerprint, "fingerprint"),
    responseJson: readText(row.response_json, "response_json"),
    createdAtMs: readCount(row.created_at_ms, "created_at_ms"),
    expiresAtMs: readCount(row.expires_at_ms, "expires_at_ms"),
  };
}

export function lookupReceipt(
  store: StateReader | StateStore,
  key: string,
  nowMs: number,
): IdempotencyReceipt | undefined {
  assertNonEmptyText(key, "key");
  assertNonNegativeInt(nowMs, "nowMs");
  return store.read((db) => {
    const row = db
      .prepare(
        "SELECT idempotency_key, fingerprint, response_json, created_at_ms, expires_at_ms FROM idempotency_receipts WHERE idempotency_key = ? AND expires_at_ms > ?",
      )
      .get(key, nowMs);
    return row === undefined ? undefined : mapReceipt(row);
  });
}

export function recordReceipt(store: StateStore, input: RecordReceiptInput): RecordReceiptResult {
  const key = assertNonEmptyText(input.key, "key");
  const fingerprint = assertNonEmptyText(input.fingerprint, "fingerprint");
  const nowMs = assertNonNegativeInt(input.nowMs, "nowMs");
  const ttlMs = assertPositiveInt(input.ttlMs, "ttlMs");
  const expiresAtMs = nowMs + ttlMs;
  if (!Number.isSafeInteger(expiresAtMs))
    throw new RangeError("expiresAtMs overflows safe integer");

  return store.tx((db) => {
    const existing = db
      .prepare(
        "SELECT idempotency_key, fingerprint, response_json, created_at_ms, expires_at_ms FROM idempotency_receipts WHERE idempotency_key = ?",
      )
      .get(key);
    if (existing !== undefined) {
      const receipt = mapReceipt(existing);
      if (receipt.expiresAtMs > nowMs) {
        if (receipt.fingerprint !== fingerprint) throw new IdempotencyConflictError(key);
        return { status: "replayed", receipt };
      }
      db.prepare(
        "UPDATE idempotency_receipts SET fingerprint = ?, response_json = ?, created_at_ms = ?, expires_at_ms = ? WHERE idempotency_key = ?",
      ).run(fingerprint, input.responseJson, nowMs, expiresAtMs, key);
    } else {
      db.prepare(
        "INSERT INTO idempotency_receipts(idempotency_key, fingerprint, response_json, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?)",
      ).run(key, fingerprint, input.responseJson, nowMs, expiresAtMs);
    }
    return {
      status: "recorded",
      receipt: {
        key,
        fingerprint,
        responseJson: input.responseJson,
        createdAtMs: nowMs,
        expiresAtMs,
      },
    };
  });
}

export function pruneExpiredReceipts(store: StateStore, nowMs: number, limit: number): number {
  assertNonNegativeInt(nowMs, "nowMs");
  assertPositiveInt(limit, "limit");
  return store.tx((db) => {
    const result = db
      .prepare(
        "DELETE FROM idempotency_receipts WHERE idempotency_key IN (SELECT idempotency_key FROM idempotency_receipts WHERE expires_at_ms <= ? ORDER BY expires_at_ms ASC LIMIT ?)",
      )
      .run(nowMs, limit);
    return Number(result.changes);
  });
}
