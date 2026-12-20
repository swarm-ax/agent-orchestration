import { randomUUID } from "node:crypto";

import {
  assertNonEmptyText,
  assertNonNegativeInt,
  assertPositiveInt,
  assertSafeAdd,
  readCount,
  readText,
  type StateReader,
  type StateStore,
} from "./store.ts";

export type SlotAcquireResult =
  | {
      readonly acquired: true;
      readonly poolKey: string;
      readonly ownerId: string;
      readonly leaseId: string;
      readonly activeCount: number;
      readonly expiresAtMs: number;
      readonly reaped: number;
    }
  | {
      readonly acquired: false;
      readonly poolKey: string;
      readonly ownerId: string;
      readonly activeCount: number;
      readonly reaped: number;
    };

export type ProviderRuntimeState = {
  readonly providerKey: string;
  readonly stateJson: string;
  readonly updatedAtMs: number;
};

export function tryAcquireSlot(
  store: StateStore,
  poolKey: string,
  ownerId: string,
  maxConcurrent: number,
  nowMs: number,
  ttlMs: number,
  metadataJson?: string,
): SlotAcquireResult {
  assertNonEmptyText(poolKey, "poolKey");
  assertNonEmptyText(ownerId, "ownerId");
  assertPositiveInt(maxConcurrent, "maxConcurrent");
  assertNonNegativeInt(nowMs, "nowMs");
  assertPositiveInt(ttlMs, "ttlMs");
  const expiresAtMs = assertSafeAdd(nowMs, ttlMs, "expiresAtMs");
  const leaseId = randomUUID();

  return store.tx((db) => {
    const reaped = Number(
      db
        .prepare("DELETE FROM active_slots WHERE pool_key = ? AND expires_at_ms <= ?")
        .run(poolKey, nowMs).changes,
    );
    const existing = db
      .prepare("SELECT owner_id FROM active_slots WHERE pool_key = ? AND owner_id = ?")
      .get(poolKey, ownerId);
    const activeCount = readCount(
      db.prepare("SELECT COUNT(*) AS n FROM active_slots WHERE pool_key = ?").get(poolKey)?.n,
      "active_slots",
    );
    if (existing !== undefined) {
      db.prepare(
        "UPDATE active_slots SET lease_id = ?, expires_at_ms = ?, metadata_json = COALESCE(?, metadata_json) WHERE pool_key = ? AND owner_id = ?",
      ).run(leaseId, expiresAtMs, metadataJson ?? null, poolKey, ownerId);
      return { acquired: true, poolKey, ownerId, leaseId, activeCount, expiresAtMs, reaped };
    }
    if (activeCount >= maxConcurrent) {
      return { acquired: false, poolKey, ownerId, activeCount, reaped };
    }
    db.prepare(
      "INSERT INTO active_slots(pool_key, owner_id, lease_id, acquired_at_ms, expires_at_ms, metadata_json) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(poolKey, ownerId, leaseId, nowMs, expiresAtMs, metadataJson ?? null);
    return {
      acquired: true,
      poolKey,
      ownerId,
      leaseId,
      activeCount: activeCount + 1,
      expiresAtMs,
      reaped,
    };
  });
}

export function renewSlot(
  store: StateStore,
  poolKey: string,
  ownerId: string,
  leaseId: string,
  nowMs: number,
  ttlMs: number,
): boolean {
  assertNonEmptyText(poolKey, "poolKey");
  assertNonEmptyText(ownerId, "ownerId");
  assertNonEmptyText(leaseId, "leaseId");
  assertNonNegativeInt(nowMs, "nowMs");
  assertPositiveInt(ttlMs, "ttlMs");
  const expiresAtMs = assertSafeAdd(nowMs, ttlMs, "expiresAtMs");

  return store.tx((db) => {
    const result = db
      .prepare(
        "UPDATE active_slots SET expires_at_ms = ? WHERE pool_key = ? AND owner_id = ? AND lease_id = ? AND expires_at_ms > ?",
      )
      .run(expiresAtMs, poolKey, ownerId, leaseId, nowMs);
    return Number(result.changes) > 0;
  });
}

export function releaseSlot(
  store: StateStore,
  poolKey: string,
  ownerId: string,
  leaseId: string,
): boolean {
  assertNonEmptyText(poolKey, "poolKey");
  assertNonEmptyText(ownerId, "ownerId");
  assertNonEmptyText(leaseId, "leaseId");
  return store.tx((db) => {
    const result = db
      .prepare("DELETE FROM active_slots WHERE pool_key = ? AND owner_id = ? AND lease_id = ?")
      .run(poolKey, ownerId, leaseId);
    return Number(result.changes) > 0;
  });
}

export function countActiveSlots(
  store: StateReader | StateStore,
  poolKey: string,
  nowMs: number,
): number {
  assertNonEmptyText(poolKey, "poolKey");
  assertNonNegativeInt(nowMs, "nowMs");
  return store.read((db) =>
    readCount(
      db
        .prepare("SELECT COUNT(*) AS n FROM active_slots WHERE pool_key = ? AND expires_at_ms > ?")
        .get(poolKey, nowMs)?.n,
      "active_slots",
    ),
  );
}

export function setProviderRuntimeState(
  store: StateStore,
  providerKey: string,
  stateJson: string,
  nowMs: number,
): ProviderRuntimeState {
  assertNonEmptyText(providerKey, "providerKey");
  assertNonNegativeInt(nowMs, "nowMs");
  JSON.parse(stateJson);
  return store.tx((db) => {
    db.prepare(
      `INSERT INTO provider_runtime_state(provider_key, state_json, updated_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT(provider_key) DO UPDATE SET
         state_json = excluded.state_json,
         updated_at_ms = excluded.updated_at_ms`,
    ).run(providerKey, stateJson, nowMs);
    return { providerKey, stateJson, updatedAtMs: nowMs };
  });
}

export function getProviderRuntimeState(
  store: StateReader | StateStore,
  providerKey: string,
): ProviderRuntimeState | undefined {
  assertNonEmptyText(providerKey, "providerKey");
  return store.read((db) => {
    const row = db
      .prepare(
        "SELECT provider_key, state_json, updated_at_ms FROM provider_runtime_state WHERE provider_key = ?",
      )
      .get(providerKey);
    if (row === undefined) return undefined;
    return {
      providerKey: readText(row.provider_key, "provider_key"),
      stateJson: readText(row.state_json, "state_json"),
      updatedAtMs: readCount(row.updated_at_ms, "updated_at_ms"),
    };
  });
}
