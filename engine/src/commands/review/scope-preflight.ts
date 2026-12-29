import { mkdirSync } from "node:fs";
import { dirname, relative } from "node:path";

import { reviewsLockPath } from "../landing/forge/state-files.ts";
import { toplevel, type Where } from "../ledger/log-repo.ts";
import { archivesOf, withLedgerSnapshot } from "../ledger/reader.ts";
import { LEDGER_LOCK } from "../ledger/store.ts";
import { deferOnUnsafeLock } from "../shared/lock-db.ts";
import { captureLedgerRevision, createLedgerRecorder, sameStamp } from "./entry-e1.ts";
import { readReviewLines } from "./record-snapshot.ts";
import { underReviewsLock, type ReviewsLock } from "./reviews-lock.ts";
export { rereadOnce, withArchiveMemo } from "./entry-e1.ts";

/** A receipt inside the checkout would change the diff Python takes after writing it. */
export function newLabelDefer(real: string, where: Where): string | undefined {
  const top = toplevel(where);
  return top === undefined || !relative(top, real).startsWith("../")
    ? "scope ledger inside checkout"
    : undefined;
}

/** Check both lock databases before creating directories or opening either lock. */
export function checkLocks(real: string): void {
  deferOnUnsafeLock(reviewsLockPath(real));
  deferOnUnsafeLock(real + LEDGER_LOCK);
}

/** Only after the read-only checks: create the ledger directory and take the reviews lock before writer admission. */
export function withScopeLock<T>(real: string, locks: ReviewsLock | undefined, work: () => T): T {
  mkdirSync(dirname(real), { recursive: true });
  return underReviewsLock(real, locks, work);
}

export function scopeRevision(real: string): () => boolean {
  const before = captureLedgerRevision(real);
  return () => {
    archivesOf(real);
    const now = captureLedgerRevision(real);
    return (
      now.length === before.length &&
      before.every(([name, stamp], i) => name === now[i]?.[0] && sameStamp(stamp, now[i][1]))
    );
  };
}

export function scopeRead<T>(real: string, env: Where["env"], read: () => T): T {
  const view = createLedgerRecorder().scanLedger(
    real,
    (scan) => readReviewLines(scan, env, false),
    { onRacyLargeArchive: () => undefined },
  );
  return withLedgerSnapshot(real, view.lines, read);
}
