import { accessSync, constants } from "node:fs";
import { dirname, resolve } from "node:path";

import { assetsLockPath } from "../commands/assets/lock.ts";
import { resolveAssetsTarget } from "../commands/assets/transaction.ts";
import { LandingLockUnusable } from "../commands/landing/forge/node-locks.ts";
import { gatesLockPath, reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import {
  AppendFailed,
  appendPreflight,
  ledgerPath,
  requireSafeWriteLock,
} from "../commands/ledger/store.ts";
import { ReviewsLockTimeoutError } from "../commands/review/reviews-lock.ts";
import { deferOnUnsafeLock, SIDECARS } from "../commands/shared/lock-db.ts";
import { action, finish, handled, type RoutingEnv } from "./types.ts";

export const RESTORE_LEDGER = "restore ledger access and rerun select";
export const ID_IN_USE =
  "pass a fresh --run-id (or --run-id auto); this ID already exists in the ledger";

/** The store preserves pre-write failures as causes of a review deferral. */
export function surfaceLockTimeout(error: unknown): void {
  if (error instanceof ReviewsLockTimeoutError) throw error;
  if (error instanceof Error && error.cause instanceof ReviewsLockTimeoutError) throw error.cause;
}

export function ledgerAccessFailed(error: unknown): boolean {
  if (error instanceof AppendFailed || error instanceof LandingLockUnusable) return true;
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code ?? "";
  return (
    ["EACCES", "EPERM", "EROFS", "ENOTDIR", "EIO", "ENOSPC", "EDQUOT"].includes(code) ||
    (error.cause !== undefined && ledgerAccessFailed(error.cause))
  );
}

export function finishLedgerFailure(): never {
  return finish(handled(1, [action(RESTORE_LEDGER)]));
}

/** A filesystem failure established while resolving or checking the ledger itself. */
export class SelectLedgerAccessFailure extends Error {}

export function writableLedger(ledger: string): string {
  try {
    try {
      accessSync(ledger, constants.R_OK | constants.W_OK);
    } catch (error) {
      // A fresh ledger in an existing writable directory can be created under its writer lock.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const real = ledgerPath(ledger, true);
    accessSync(dirname(real), constants.W_OK | constants.X_OK);
    return real;
  } catch (error) {
    if (ledgerAccessFailed(error))
      throw new SelectLedgerAccessFailure(RESTORE_LEDGER, { cause: error });
    throw error;
  }
}

export function checkSelectLocks(real: string, run: string | undefined, index?: string): void {
  appendPreflight(real);
  requireSafeWriteLock({ real });
  if (run !== undefined) deferOnUnsafeLock(reviewsLockPath(real));
  if (index !== undefined) deferOnUnsafeLock(gatesLockPath(index), SIDECARS);
}

export function precheckReviewsLock(ledger: string): string {
  const real = writableLedger(ledger);
  deferOnUnsafeLock(reviewsLockPath(real));
  return real;
}

export function precheckFollowupLock(env: RoutingEnv): void {
  const path = resolveAssetsTarget(resolve(env.cwd, env.assetsPath));
  deferOnUnsafeLock(assetsLockPath(path));
}
