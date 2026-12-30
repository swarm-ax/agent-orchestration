import { skillVersion } from "../commands/ops/usage-store.ts";
import type { ReadJournal } from "../commands/review/entry-e1.ts";
import type { Row } from "../commands/review/projection.ts";
import { reviewWriter } from "../commands/review/review-append.ts";
import { underReviewsLock, type ReviewsLock } from "../commands/review/reviews-lock.ts";
import type { TailInvalidates } from "../commands/review/tail-guard.ts";
import { withGatesLock, type SelectHost } from "./plan-gate.ts";
import {
  checkSelectLocks,
  ledgerAccessFailed,
  precheckReviewsLock,
  surfaceLockTimeout,
  writableLedger,
} from "./select-lock-preflight.ts";
import { conflictDefer, type RoutingEnv } from "./types.ts";

export {
  finishLedgerFailure,
  ledgerAccessFailed,
  RESTORE_LEDGER,
  SelectLedgerAccessFailure,
  writableLedger,
} from "./select-lock-preflight.ts";

export type Target = {
  companion?: Row | undefined;
  ledger: string;
  gatesIndex?: string | undefined;
  assetsPath: string;
  assets: SelectHost["assets"];
  env: Readonly<Record<string, string | undefined>>;
  journal: ReadJournal;
  /** The command's lock-wait budget, shared by every attempt and lock. */
  locks: ReviewsLock;
  invalidates?: TailInvalidates | undefined;
  hooks?: RoutingEnv["selectHooks"];
  attempt?: number | undefined;
  /** Recheck the whole snapshot under the reviews lock before taking lower-level locks. */
  wholeSnapshot?: true | undefined;
};

/** Acquires `.reviews.lock.sqlite` for a cap refusal when `--ref` and `--run-id` are set. */
export function verifyUnderReviewsLock(
  ledger: string,
  journal: ReadJournal,
  locks: ReviewsLock,
): void {
  const real = precheckReviewsLock(ledger);
  if (!journal.verifySnapshot()) conflictDefer("the host changed meanwhile");
  const changed = underReviewsLock(real, locks, () =>
    journal.verifySnapshot() ? undefined : "the host changed meanwhile",
  );
  if (changed !== undefined) conflictDefer(changed);
}
export function append(
  target: Target,
  row: Row,
  run: string | undefined,
): { ok: boolean; gateWarning: boolean } {
  const { ledger, assetsPath, env, journal, invalidates } = target;
  const file = journal.readFile(assetsPath);
  if (file.kind !== "file") return conflictDefer("the host changed meanwhile");
  const assets = { map: target.assets, text: file.bytes.toString("utf8") };
  const state = { hostVerified: false };
  journal.addCheck(() => {
    state.hostVerified = true;
    return true;
  });
  const writer = reviewWriter(ledger, assets, {
    env,
    skillVersion: skillVersion(),
    locks: target.locks,
  });
  const checkAndWrite = () =>
    writer(
      row,
      () => {
        if (journal.verify(target.companion || invalidates === undefined ? {} : { invalidates }))
          return undefined;
        return state.hostVerified ? "the ledger changed meanwhile" : "the host changed meanwhile";
      },
      undefined,
      target.companion,
    );
  // Acquire gates.json.lock.sqlite while holding .reviews.lock.sqlite, matching Python's lock order.
  const lockAndWrite = () => withGatesLock(target.gatesIndex, target.locks, checkAndWrite);
  try {
    const real = writableLedger(ledger);
    checkSelectLocks(real, run, target.gatesIndex);
    writer.check();
    if (target.wholeSnapshot && !journal.verify()) conflictDefer("the host changed meanwhile");
    target.hooks?.beforeLock?.(target.attempt ?? 0);
    const done =
      run === undefined
        ? lockAndWrite()
        : underReviewsLock(real, target.locks, () => {
            const start = target.hooks?.onLockMs === undefined ? 0 : globalThis.performance.now();
            try {
              if (target.wholeSnapshot && !journal.verifySnapshot())
                conflictDefer("the host changed meanwhile");
              state.hostVerified = false;
              return lockAndWrite();
            } finally {
              target.hooks?.onLockMs?.(globalThis.performance.now() - start);
            }
          });
    if (done.value !== undefined) conflictDefer(done.value);
    return { ok: true, gateWarning: done.gateWarning };
  } catch (error) {
    surfaceLockTimeout(error);
    if (!ledgerAccessFailed(error)) throw error;
    return { ok: false, gateWarning: false };
  }
}
