// Bounded daily retention pruning for lineage.db (#617 S1b, spec §3.2): uses existing v4
// rollup_cursors('lineage_prune') to prune >30d void / >90d blobs and >90d inactive families.
import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { assertNonNegativeInt, readCount, type StateStore } from "./store.ts";

export const LINEAGE_PRUNE_CURSOR = "lineage_prune";
export const LINEAGE_PRUNE_INTERVAL_MS = 86_400_000;
export const LINEAGE_PRUNE_BATCH_LIMIT = 500;
export const LINEAGE_WAL_CHECKPOINT_BYTES = 4 * 1024 * 1024;
const [CUR, INT, LIM] = [
  LINEAGE_PRUNE_CURSOR,
  LINEAGE_PRUNE_INTERVAL_MS,
  LINEAGE_PRUNE_BATCH_LIMIT,
];
const [VOID_MS, ACTIVE_MS] = [30 * INT, 90 * INT];
export type LineagePruneResult = Readonly<Record<"ran" | "checkpointed", boolean>> &
  Readonly<Record<"deletedVoidBlobs" | "deletedBlobs" | "deletedLineage", number>>;
const SKIPPED: LineagePruneResult = {
  ran: false,
  deletedVoidBlobs: 0,
  deletedBlobs: 0,
  deletedLineage: 0,
  checkpointed: false,
};
const Q = {
  due: "SELECT updated_at_ms FROM rollup_cursors WHERE stream_name = ?",
  void: "DELETE FROM certified_blobs WHERE rowid IN (SELECT rowid FROM certified_blobs WHERE verified_head_sha LIKE '%!' AND created_at_ms < ? LIMIT ?)",
  blob: "DELETE FROM certified_blobs WHERE rowid IN (SELECT rowid FROM certified_blobs WHERE created_at_ms < ? LIMIT ?)",
  lin: "DELETE FROM pr_lineage WHERE rowid IN (SELECT p.rowid FROM pr_lineage p WHERE p.updated_at_ms < ? AND NOT EXISTS (SELECT 1 FROM pr_lineage a WHERE a.repo = p.repo AND a.lineage_id = p.lineage_id AND a.updated_at_ms >= ?) LIMIT ?)",
  cur: "INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES (?, 0, ?) ON CONFLICT(stream_name) DO UPDATE SET updated_at_ms = excluded.updated_at_ms",
} as const;
const isDue = (db: DatabaseSync, nowMs: number): boolean => {
  const row = db.prepare(Q.due).get(CUR);
  return row === undefined || nowMs - readCount(row.updated_at_ms, "updated_at_ms") >= INT;
};

/** Runs daily bounded lineage pruning and passive WAL checkpointing when >= 24h elapsed. */
export function pruneLineageIfDue(store: StateStore, nowMs: number): LineagePruneResult {
  assertNonNegativeInt(nowMs, "nowMs");
  if (!store.read((db) => isDue(db, nowMs))) return SKIPPED;
  const [vc, ac] = [Math.max(0, nowMs - VOID_MS), Math.max(0, nowMs - ACTIVE_MS)];
  const pruned = store.tx((db) => {
    if (!isDue(db, nowMs)) return undefined;
    const deletedVoidBlobs = Number(db.prepare(Q.void).run(vc, LIM).changes);
    const deletedBlobs = Number(db.prepare(Q.blob).run(ac, LIM).changes);
    const deletedLineage = Number(db.prepare(Q.lin).run(ac, ac, LIM).changes);
    db.prepare(Q.cur).run(CUR, nowMs);
    return { deletedVoidBlobs, deletedBlobs, deletedLineage };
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
