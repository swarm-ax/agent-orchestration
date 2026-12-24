// `receipts.bind` and the `ok` row of `_dispatch_result`. The bind holds the reviews lock as Python
// does, reading the rounds and the binding again inside it.
import { readFileSync, realpathSync } from "node:fs";

import { AppendFailed } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { reviewWriter } from "../commands/review/review-append.ts";
import { underReviewsLock } from "../commands/review/reviews-lock.ts";
import type { Accepted } from "./receipt-lookup.ts";
import { action, type DispatchEnv, type DispatchResult, handled } from "./result.ts";
import { boundRow, checkRow, type Plan } from "./verdict-rows.ts";
import { requireFirstRound, requireUnbound } from "./verdict-state.ts";

export function record(plan: Plan, accepted: Accepted, env: DispatchEnv): DispatchResult {
  const { ledger, assets, assetsPath, row } = accepted;
  const text = readFileSync(assetsPath, "utf8");
  const options = { env: env.env ?? {}, skillVersion: skillVersion() };
  const write = reviewWriter(ledger, { map: assets, text }, options);
  write.check();
  const [bound, checked] = [boundRow(plan), checkRow(plan)];
  const unbound = (): undefined => {
    requireUnbound(ledger, row.run_id);
  };
  try {
    underReviewsLock(realpathSync.native(ledger), undefined, () => {
      requireFirstRound(plan.subject.number, ledger);
      write(bound, unbound);
      return true;
    });
  } catch (error) {
    if (!(error instanceof AppendFailed)) throw error;
    return handled(1, [action("restore ledger access and rerun dispatch-check")]);
  }
  try {
    write(checked, () => undefined);
  } catch {
    const retry = action("restore ledger access and rerun the same check");
    return handled(1, ["dispatch-check: ok", retry]);
  }
  return handled(0, ["dispatch-check: ok", action("none; dispatch verified")]);
}
