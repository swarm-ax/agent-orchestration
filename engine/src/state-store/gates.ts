import {
  assertNonEmptyText,
  assertNonNegativeInt,
  assertPositiveInt,
  readCount,
  readText,
  type StateReader,
  type StateStore,
} from "./store.ts";

export type PendingGate = {
  readonly gateKey: string;
  readonly kind: string;
  readonly payloadJson: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly updatedAtMs: number;
};

export type UpsertGateInput = {
  readonly gateKey: string;
  readonly kind: string;
  readonly payloadJson: string;
  readonly nowMs: number;
  readonly ttlMs: number;
};

function mapGate(row: Record<string, unknown>): PendingGate {
  return {
    gateKey: readText(row.gate_key, "gate_key"),
    kind: readText(row.kind, "kind"),
    payloadJson: readText(row.payload_json, "payload_json"),
    createdAtMs: readCount(row.created_at_ms, "created_at_ms"),
    expiresAtMs: readCount(row.expires_at_ms, "expires_at_ms"),
    updatedAtMs: readCount(row.updated_at_ms, "updated_at_ms"),
  };
}

export function upsertGate(store: StateStore, input: UpsertGateInput): PendingGate {
  const gateKey = assertNonEmptyText(input.gateKey, "gateKey");
  const kind = assertNonEmptyText(input.kind, "kind");
  const nowMs = assertNonNegativeInt(input.nowMs, "nowMs");
  const ttlMs = assertPositiveInt(input.ttlMs, "ttlMs");
  const expiresAtMs = nowMs + ttlMs;
  if (!Number.isSafeInteger(expiresAtMs))
    throw new RangeError("expiresAtMs overflows safe integer");

  return store.tx((db) => {
    db.prepare(
      `INSERT INTO pending_gates(gate_key, kind, payload_json, created_at_ms, expires_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(gate_key) DO UPDATE SET
         kind = excluded.kind,
         payload_json = excluded.payload_json,
         expires_at_ms = excluded.expires_at_ms,
         updated_at_ms = excluded.updated_at_ms`,
    ).run(gateKey, kind, input.payloadJson, nowMs, expiresAtMs, nowMs);
    const row = db
      .prepare(
        "SELECT gate_key, kind, payload_json, created_at_ms, expires_at_ms, updated_at_ms FROM pending_gates WHERE gate_key = ?",
      )
      .get(gateKey);
    if (row === undefined) throw new Error(`Gate "${gateKey}" missing after upsert`);
    return mapGate(row);
  });
}

export function getGate(
  store: StateReader | StateStore,
  gateKey: string,
  nowMs: number,
): PendingGate | undefined {
  assertNonEmptyText(gateKey, "gateKey");
  assertNonNegativeInt(nowMs, "nowMs");
  return store.read((db) => {
    const row = db
      .prepare(
        "SELECT gate_key, kind, payload_json, created_at_ms, expires_at_ms, updated_at_ms FROM pending_gates WHERE gate_key = ? AND expires_at_ms > ?",
      )
      .get(gateKey, nowMs);
    return row === undefined ? undefined : mapGate(row);
  });
}

export function deleteGate(store: StateStore, gateKey: string): boolean {
  assertNonEmptyText(gateKey, "gateKey");
  return store.tx((db) => {
    const result = db.prepare("DELETE FROM pending_gates WHERE gate_key = ?").run(gateKey);
    return Number(result.changes) > 0;
  });
}

export function listGates(
  store: StateReader | StateStore,
  nowMs: number,
  kind?: string,
): PendingGate[] {
  assertNonNegativeInt(nowMs, "nowMs");
  return store.read((db) => {
    const rows =
      kind === undefined
        ? db
            .prepare(
              "SELECT gate_key, kind, payload_json, created_at_ms, expires_at_ms, updated_at_ms FROM pending_gates WHERE expires_at_ms > ? ORDER BY expires_at_ms ASC, gate_key ASC",
            )
            .all(nowMs)
        : db
            .prepare(
              "SELECT gate_key, kind, payload_json, created_at_ms, expires_at_ms, updated_at_ms FROM pending_gates WHERE kind = ? AND expires_at_ms > ? ORDER BY expires_at_ms ASC, gate_key ASC",
            )
            .all(assertNonEmptyText(kind, "kind"), nowMs);
    return rows.map((row) => mapGate(row));
  });
}

export function reapExpiredGates(store: StateStore, nowMs: number, limit: number): number {
  assertNonNegativeInt(nowMs, "nowMs");
  assertPositiveInt(limit, "limit");
  return store.tx((db) => {
    const result = db
      .prepare(
        "DELETE FROM pending_gates WHERE gate_key IN (SELECT gate_key FROM pending_gates WHERE expires_at_ms <= ? ORDER BY expires_at_ms ASC LIMIT ?)",
      )
      .run(nowMs, limit);
    return Number(result.changes);
  });
}
