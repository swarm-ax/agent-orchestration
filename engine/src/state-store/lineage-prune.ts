// Bounded daily retention pruning for lineage.db (#617 S1b, spec §3.2): uses existing v4
// rollup_cursors('lineage_prune') to prune >30d void blobs, >90d blobs, and >90d inactive
// pr_lineage families (LIMIT 500 per rule), plus passive WAL checkpoint when -wal > 4 MiB.
import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { assertNonNegativeInt, readCount, type StateStore } from "./store.ts";

export const LINEAGE_PRUNE_CURSOR = "lineage_prune";
export const LINEAGE_PRUNE_INTERVAL_MS = 86_400_000;
export const LINEAGE_PRUNE_BATCH_LIMIT = 500;
export const LINEAGE_WAL_CHECKPOINT_BYTES = 4 * 1024 * 1024;
const VOID_RETENTION_MS = 30 * LINEAGE_PRUNE_INTERVAL_MS;
const ACTIVE_RETENTION_MS = 90 * LINEAGE_PRUNE_INTERVAL_MS;

export interface LineagePruneResult {
  readonly ran: boolean;
  readonly deletedVoidBlobs: number;
  readonly deletedBlobs: number;
  readonly deletedLineage: number;
  readonly checkpointed: boolean;
}

const SKIPPED: LineagePruneResult = {
  ran: false,
  deletedVoidBlobs: 0,
  deletedBlobs: 0,
  deletedLineage: 0,
  checkpointed: false,
};

function readLastPruneMs(db: DatabaseSync): number | undefined {
  const row = db
    .prepare("SELECT updated_at_ms FROM rollup_cursors WHERE stream_name = ?")
    .get(LINEAGE_PRUNE_CURSOR);
  return row === undefined ? undefined : readCount(row.updated_at_ms, "updated_at_ms");
}

function isDue(db: DatabaseSync, nowMs: number): boolean {
  const last = readLastPruneMs(db);
  return last === undefined || nowMs - last >= LINEAGE_PRUNE_INTERVAL_MS;
}

/** Runs daily bounded lineage pruning and passive WAL checkpointing when >= 24h elapsed. */
export function pruneLineageIfDue(store: StateStore, nowMs: number): LineagePruneResult {
  assertNonNegativeInt(nowMs, "nowMs");
  if (!store.read((db) => isDue(db, nowMs))) return SKIPPED;

  const voidCutoff = Math.max(0, nowMs - VOID_RETENTION_MS);
  const activeCutoff = Math.max(0, nowMs - ACTIVE_RETENTION_MS);
  const pruned = store.tx((db) => {
    if (!isDue(db, nowMs)) return undefined;
    const voidRes = db
      .prepare(
        `DELETE FROM certified_blobs WHERE rowid IN (
           SELECT rowid FROM certified_blobs
           WHERE verified_head_sha LIKE '%!' AND created_at_ms < ?
           LIMIT ?
         )`,
      )
      .run(voidCutoff, LINEAGE_PRUNE_BATCH_LIMIT);
    const blobRes = db
      .prepare(
        `DELETE FROM certified_blobs WHERE rowid IN (
           SELECT rowid FROM certified_blobs
           WHERE created_at_ms < ?
           LIMIT ?
         )`,
      )
      .run(activeCutoff, LINEAGE_PRUNE_BATCH_LIMIT);
    const linRes = db
      .prepare(
        `DELETE FROM pr_lineage WHERE rowid IN (
           SELECT p.rowid FROM pr_lineage p
           WHERE p.updated_at_ms < ?
             AND NOT EXISTS (
               SELECT 1 FROM pr_lineage a
               WHERE a.repo = p.repo AND a.lineage_id = p.lineage_id AND a.updated_at_ms >= ?
             )
           LIMIT ?
         )`,
      )
      .run(activeCutoff, activeCutoff, LINEAGE_PRUNE_BATCH_LIMIT);
    db.prepare(
      `INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms)
       VALUES (?, 0, ?)
       ON CONFLICT(stream_name) DO UPDATE SET updated_at_ms = excluded.updated_at_ms`,
    ).run(LINEAGE_PRUNE_CURSOR, nowMs);
    return {
      deletedVoidBlobs: Number(voidRes.changes),
      deletedBlobs: Number(blobRes.changes),
      deletedLineage: Number(linRes.changes),
    };
  });
  if (pruned === undefined) return SKIPPED;

  let checkpointed = false;
  try {
    const wal = statSync(`${store.path}-wal`, { throwIfNoEntry: false });
    if (wal !== undefined && wal.size > LINEAGE_WAL_CHECKPOINT_BYTES) {
      store.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
      checkpointed = true;
    }
  } catch {
    // Passive checkpoint is best-effort; never fail a closing turn.
  }
  return { ran: true, ...pruned, checkpointed };
}
