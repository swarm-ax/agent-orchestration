// Bounded daily retention pruning for lineage.db (#617 S1b, spec §3.2): uses existing v4
// rollup_cursors('lineage_prune') to prune >30d void / >90d blobs and >90d inactive families.
import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { assertNonNegativeInt, readCount, type StateStore } from "./store.ts";

export const LINEAGE_PRUNE_CURSOR = "lineage_prune";
export const LINEAGE_PRUNE_INTERVAL_MS = 86_400_000;
export const LINEAGE_PRUNE_BATCH_LIMIT = 500;
export const LINEAGE_WAL_CHECKPOINT_BYTES = 4 * 1024 * 1024;
export type LineagePruneResult = Readonly<Record<"ran" | "checkpointed", boolean>> &
  Readonly<Record<"deletedVoidBlobs" | "deletedBlobs" | "deletedLineage", number>>;
const [CUR, DAY, LIM] = [
  LINEAGE_PRUNE_CURSOR,
  LINEAGE_PRUNE_INTERVAL_MS,
  LINEAGE_PRUNE_BATCH_LIMIT,
];
const ZERO = { deletedVoidBlobs: 0, deletedBlobs: 0, deletedLineage: 0 };
const SKIP: LineagePruneResult = { ran: false, ...ZERO, checkpointed: false };
const Q = {
  due: "SELECT updated_at_ms FROM rollup_cursors WHERE stream_name = ?",
  void: "DELETE FROM certified_blobs WHERE rowid IN (SELECT rowid FROM certified_blobs WHERE verified_head_sha LIKE '%!' AND created_at_ms < ? LIMIT ?)",
  blob: "DELETE FROM certified_blobs WHERE rowid IN (SELECT rowid FROM certified_blobs WHERE created_at_ms < ? LIMIT ?)",
  lin: "DELETE FROM pr_lineage WHERE rowid IN (SELECT p.rowid FROM pr_lineage p WHERE p.updated_at_ms < ? AND NOT EXISTS (SELECT 1 FROM pr_lineage a WHERE a.repo = p.repo AND a.lineage_id = p.lineage_id AND a.updated_at_ms >= ?) LIMIT ?)",
  cur: "INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES (?, 0, ?) ON CONFLICT(stream_name) DO UPDATE SET updated_at_ms = excluded.updated_at_ms",
} as const;
const isDue = (db: DatabaseSync, now: number) => {
  const r = db.prepare(Q.due).get(CUR);
  return !r || now - readCount(r.updated_at_ms, "updated_at_ms") >= DAY;
};
/** Runs daily bounded lineage pruning and passive WAL checkpointing when >= 24h elapsed. */
export function pruneLineageIfDue(store: StateStore, nowMs: number): LineagePruneResult {
  assertNonNegativeInt(nowMs, "nowMs");
  if (!store.read((db) => isDue(db, nowMs))) return SKIP;
  const [vc, ac] = [Math.max(0, nowMs - 30 * DAY), Math.max(0, nowMs - 90 * DAY)];
  const p = store.tx((db) => {
    if (!isDue(db, nowMs)) return undefined;
    const deletedVoidBlobs = Number(db.prepare(Q.void).run(vc, LIM).changes);
    const deletedBlobs = Number(db.prepare(Q.blob).run(ac, LIM).changes);
    const deletedLineage = Number(db.prepare(Q.lin).run(ac, ac, LIM).changes);
    db.prepare(Q.cur).run(CUR, nowMs);
    return { deletedVoidBlobs, deletedBlobs, deletedLineage };
  });
  if (!p) return SKIP;
  let checkpointed = false;
  try {
    const wal = statSync(`${store.path}-wal`, { throwIfNoEntry: false });
    if (wal && wal.size > LINEAGE_WAL_CHECKPOINT_BYTES) {
      store.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
      checkpointed = true;
    }
  } catch {
    // Best-effort passive checkpoint.
  }
  return { ran: true, ...p, checkpointed };
}
