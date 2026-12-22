import type { SQLOutputValue } from "node:sqlite";

import {
  assertNonEmptyText,
  assertNonNegativeInt,
  readCount,
  readText,
  type StateReader,
  type StateStore,
} from "./store.ts";

export type EffortCeiling = {
  readonly scopeKey: string;
  readonly maxEffort: string;
  readonly reason: string;
  readonly source: string;
  readonly recordedAtMs: number;
  readonly expiresAtMs: number;
};

function toEffortCeiling(row: Record<string, SQLOutputValue>): EffortCeiling {
  return {
    scopeKey: readText(row.scope_key, "scope_key"),
    maxEffort: readText(row.max_effort, "max_effort"),
    reason: readText(row.reason, "reason"),
    source: readText(row.source, "source"),
    recordedAtMs: readCount(row.recorded_at_ms, "recorded_at_ms"),
    expiresAtMs: readCount(row.expires_at_ms, "expires_at_ms"),
  };
}

export function recordEffortCeiling(store: StateStore, entry: EffortCeiling): void {
  const { scopeKey, maxEffort, reason, source, recordedAtMs, expiresAtMs } = entry;
  assertNonEmptyText(scopeKey, "scopeKey");
  assertNonEmptyText(maxEffort, "maxEffort");
  assertNonEmptyText(reason, "reason");
  assertNonEmptyText(source, "source");
  assertNonNegativeInt(recordedAtMs, "recordedAtMs");
  assertNonNegativeInt(expiresAtMs, "expiresAtMs");
  if (expiresAtMs <= recordedAtMs) throw new RangeError("expiresAtMs must be after recordedAtMs");

  store.tx((db): unknown => {
    db.prepare(`
      INSERT INTO effort_ceilings(scope_key, max_effort, reason, source, recorded_at_ms, expires_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_key) DO UPDATE SET
        max_effort = excluded.max_effort, reason = excluded.reason, source = excluded.source,
        recorded_at_ms = excluded.recorded_at_ms, expires_at_ms = excluded.expires_at_ms
    `).run(scopeKey, maxEffort, reason, source, recordedAtMs, expiresAtMs);
    return undefined;
  });
}

export function getActiveEffortCeiling(
  store: StateReader,
  scopeKey: string,
  nowMs: number,
): EffortCeiling | undefined {
  assertNonEmptyText(scopeKey, "scopeKey");
  assertNonNegativeInt(nowMs, "nowMs");
  return store.read((db) => {
    const row = db
      .prepare("SELECT * FROM effort_ceilings WHERE scope_key = ? AND expires_at_ms > ?")
      .get(scopeKey, nowMs);
    return row === undefined ? undefined : toEffortCeiling(row);
  });
}

export function listActiveEffortCeilings(store: StateReader, nowMs: number): EffortCeiling[] {
  assertNonNegativeInt(nowMs, "nowMs");
  return store.read((db) =>
    db
      .prepare("SELECT * FROM effort_ceilings WHERE expires_at_ms > ? ORDER BY scope_key")
      .all(nowMs)
      .map(toEffortCeiling),
  );
}

export function clearEffortCeiling(store: StateStore, scopeKey: string): boolean {
  assertNonEmptyText(scopeKey, "scopeKey");
  return store.tx(
    (db) =>
      db.prepare("DELETE FROM effort_ceilings WHERE scope_key = ?").run(scopeKey).changes === 1,
  );
}

export function pruneExpiredEffortCeilings(store: StateStore, nowMs: number): number {
  assertNonNegativeInt(nowMs, "nowMs");
  return store.tx((db) =>
    readCount(
      db.prepare("DELETE FROM effort_ceilings WHERE expires_at_ms <= ?").run(nowMs).changes,
      "pruned effort ceilings",
    ),
  );
}
