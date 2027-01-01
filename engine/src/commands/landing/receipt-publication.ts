import { Defer } from "../review/report-text.ts";
import type { landingReviewsLock } from "./forge/recheck.ts";
import type { StageText } from "./forge/state-files.ts";
import { receiptRevision } from "./governance.ts";
import { INPUTS_CHANGED } from "./stop.ts";

type Locks = Pick<ReturnType<typeof landingReviewsLock>, "publish">;
type Output = { target: string; bytes: string; stage: StageText };
type Request = {
  locks: Locks;
  deadline: number | undefined;
  ledger: string;
  realpath: () => string;
  // Strict comparison to the approved scan, outside the locks.
  current: () => boolean;
  // Fetch the target tip and range now, returning a local comparison only.
  prepareTarget: () => () => boolean;
  // Local policy, assets, checkout, saved receipt and forge-state watches.
  inputs: () => void;
  validateEffect: () => void;
  output?: Output;
  // Already prepared append using the held ledger lock, never a locking writer.
  consumeLocked?: () => void;
  retried?: boolean;
};
type Result = "published" | "checked" | "changed" | "held";

export function publishReceipt(request: Request): Result {
  const { locks, deadline, ledger, output } = request;
  const changed = request.retried === true ? "held" : "changed";
  const commit = (replace?: () => void): Result => {
    if (request.realpath() !== ledger) return changed;
    const unchanged = receiptRevision(ledger);
    if (!request.current()) return changed;
    const target = request.prepareTarget();
    const stable = locks.publish(deadline, () => {
      request.inputs();
      request.validateEffect();
      if (!target() || request.realpath() !== ledger || !unchanged()) return false;
      request.consumeLocked?.();
      replace?.();
      return true;
    });
    return stable ? (replace ? "published" : "checked") : changed;
  };
  if (!output) return commit();
  let result: Result = "held";
  output.stage(output.target, output.bytes, (replace) => {
    result = commit(replace);
  });
  return result;
}

type Checks = Pick<Request, "realpath" | "current" | "inputs"> & {
  deadline: () => number | undefined;
};
type Publisher = {
  watch: (check: Request["prepareTarget"], real: string) => void;
  invalidated: () => boolean;
  reload: () => void;
  publish: (target: string, bytes: string, validateEffect: () => void) => boolean;
};

export function receiptPublisher(locks: Locks, stage: StageText, checks: Checks): Publisher {
  let prepareTarget: Request["prepareTarget"] | undefined;
  let ledger = "";
  let invalidated = false;
  return {
    watch(check, real) {
      prepareTarget = check;
      ledger = real;
    },
    invalidated: () => invalidated,
    reload: () => {
      invalidated = false;
    },
    publish: (target, bytes, validateEffect) => {
      if (!prepareTarget) throw new Defer(INPUTS_CHANGED);
      const output = { target, bytes, stage };
      const deadline = checks.deadline();
      const result = publishReceipt({
        ...checks,
        locks,
        deadline,
        ledger,
        prepareTarget,
        validateEffect,
        output,
      });
      invalidated = result === "changed";
      return result === "published";
    },
  };
}
