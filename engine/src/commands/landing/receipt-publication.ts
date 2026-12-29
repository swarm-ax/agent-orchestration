import { suffixesOf } from "../ledger/reader.ts";
import { captureLedgerRevision, sameStamp } from "../review/entry-e1.ts";
import type { landingReviewsLock } from "./forge/recheck.ts";
import type { StageText } from "./forge/state-files.ts";

type Output = { target: string; bytes: string; stage: StageText };
export type ReceiptRequest = {
  locks: Pick<ReturnType<typeof landingReviewsLock>, "publish">;
  deadline: number | undefined;
  ledger: string;
  realpath: () => string;
  current: () => boolean;
  /** Prepare the live range outside the locks and return its existing plan veto. */
  prepareTarget: () => () => boolean;
  /** Policy, assets, checkout, saved receipt and forge-state watches; file reads only. */
  inputs: () => void;
  validateEffect: () => void;
  probe: () => void;
  finalInputs: () => void;
  checkDeadline: () => void;
  output?: Output;
  retried?: boolean;
};
export type ReceiptResult = "published" | "checked" | "changed" | "held";

function ledgerUnchanged(real: string): () => boolean {
  const before = captureLedgerRevision(real);
  return () => {
    const companion = (s: string) =>
      s.startsWith(".rollup") || s === ".order" || s === ".usage.jsonl";
    if (suffixesOf(real).some(companion)) return false;
    const after = captureLedgerRevision(real);
    return (
      before.length === after.length &&
      before.every(([path, stamp], i) => {
        const next = after[i];
        return next !== undefined && path === next[0] && sameStamp(stamp, next[1]);
      })
    );
  };
}

/**
 * Publishes an approved receipt, or only checks it without `output`. The bytes are staged and the
 * target is read first; the last comparisons and the replacement share the reviews lock and the
 * ledger writer lock. Every refusal, returned or thrown, leaves the previous receipt.
 */
export function publishReceipt(request: ReceiptRequest): ReceiptResult {
  const { locks, deadline, ledger, output } = request;
  const changed = request.retried === true ? "held" : "changed";
  const commit = (replace?: () => void): ReceiptResult => {
    if (request.realpath() !== ledger) return changed;
    const unchanged = ledgerUnchanged(ledger);
    if (!request.current()) return changed;
    const target = request.prepareTarget();
    const stable = locks.publish(
      deadline,
      () => {
        request.inputs();
        request.validateEffect();
        if (request.realpath() !== ledger || !unchanged() || !target()) return false;
        request.probe();
        request.finalInputs();
        if (request.realpath() !== ledger || !unchanged()) return false;
        request.checkDeadline();
        replace?.();
        return true;
      },
      ledger,
    );
    return stable ? (replace ? "published" : "checked") : changed;
  };
  if (!output) return commit();
  let result: ReceiptResult = "held";
  output.stage(output.target, output.bytes, (replace) => {
    result = commit(replace);
  });
  return result;
}
