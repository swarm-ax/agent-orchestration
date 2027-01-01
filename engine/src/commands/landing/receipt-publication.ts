import type { landingReviewsLock } from "./forge/recheck.ts";
import type { StageText } from "./forge/state-files.ts";
import { receiptRevision } from "./governance.ts";

type Locks = ReturnType<typeof landingReviewsLock>;
type Output = { target: string; bytes: string; stage: StageText };
export type ReceiptRequest = {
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

export function publishReceipt(request: ReceiptRequest): Result {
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
