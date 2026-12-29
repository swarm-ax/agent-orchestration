import { gatesLockPath } from "../commands/landing/forge/state-files.ts";
import { LEDGER_LOCK, withLedgerLock } from "../commands/ledger/store.ts";
import { installedVersion } from "../commands/review/node-round-helpers.ts";
import { reviewWriter } from "../commands/review/review-append.ts";
import { underReviewsLock, type ReviewsLock } from "../commands/review/reviews-lock.ts";
import { precheckGate } from "./defer-gate-io.ts";
import { deferGatePorts, GATE_RECORD_WARNING, recordGate, type Gate } from "./defer-gate-ports.ts";
import type { HoldInputs } from "./quota-hold-inputs.ts";
import {
  checkSelectLocks,
  finishLedgerFailure,
  ledgerAccessFailed,
  writableLedger,
} from "./select-lock-preflight.ts";
import { lockBudget, type RoutingEnv } from "./types.ts";

export type QuotaHoldTarget = HoldInputs & {
  ledger: string;
  ref: string;
  runId: string | undefined;
  nowMs: number;
  capMarks: readonly string[] | undefined;
  /** Raises when the host changed since it was read. */
  verify: () => void;
};

/** Gate recording and the row writer can reuse the lock we already took for this exact path. */
function heldLock(path: string): ReviewsLock["lock"] {
  return (requested, work) => {
    if (requested !== path) throw new Error("the hold ledger moved");
    return work();
  };
}

/** Gate telemetry reuses the locks acquired before the follow-up. */
export function recordQuotaGate(
  real: string,
  assets: HoldInputs["assets"],
  env: RoutingEnv,
  capMarks: readonly string[] | undefined,
  gate: Gate,
  hold: Parameters<typeof recordGate>[2],
): string[] {
  const gateNotes: string[] = [];
  try {
    const ports = deferGatePorts(real, assets, env, gateNotes);
    const gateLock = heldLock(gatesLockPath(real + ".gates.json"));
    const writer = reviewWriter(real, assets, {
      env: env.env,
      skillVersion: installedVersion(),
      locks: { lock: heldLock(real + LEDGER_LOCK) },
    });
    const shadow = capMarks?.map((current) => ({
      reader: "cap",
      current,
      shadow: "unresolved",
    }));
    recordGate(
      {
        ...ports,
        files: { ...ports.files, makedirs: () => {} },
        locks: {
          lock: gateLock,
          tryLock: (path, work) => ({ value: gateLock(path, work) }),
        },
        append: (row, companion) => {
          const event =
            shadow !== undefined && shadow.length > 0 ? { ...row, ref_shadow: shadow } : row;
          writer(event, () => undefined, undefined, companion);
        },
      },
      gate,
      hold,
    );
  } catch {
    gateNotes.push(GATE_RECORD_WARNING);
  }
  return gateNotes;
}

/** Every refusal that needs no lock. */
export function precheckQuotaHold(target: QuotaHoldTarget, env: RoutingEnv, stamp: string): string {
  const real = writableLedger(target.ledger);
  checkSelectLocks(real, target.runId, real + ".gates.json");
  precheckGate({ ...target, ledger: real, env }, stamp, false);
  return real;
}

/** Acquire in the receipt writer's order before recording a follow-up. */
export function withQuotaHoldLocks<T>(
  target: QuotaHoldTarget,
  env: RoutingEnv,
  stamp: string,
  work: (real: string, now: ReturnType<typeof precheckGate>) => T,
): T {
  const state = { writingFollowup: false };
  try {
    const real = precheckQuotaHold(target, env, stamp);
    const gate = { ...target, ledger: real, env };
    target.verify();

    const locks = lockBudget(env);
    const write = () =>
      locks.lock(gatesLockPath(real + ".gates.json"), () => {
        const now = precheckGate(gate, stamp, false);
        return withLedgerLock(
          real,
          () => {
            target.verify();
            state.writingFollowup = true;
            return work(real, now);
          },
          locks,
        );
      });
    return target.runId === undefined ? write() : underReviewsLock(real, locks, write);
  } catch (error) {
    if (!state.writingFollowup && ledgerAccessFailed(error)) finishLedgerFailure();
    throw error;
  }
}
