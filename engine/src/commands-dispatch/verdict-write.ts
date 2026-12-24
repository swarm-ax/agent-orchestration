// `receipts.bind` and the `ok` row of `_dispatch_result`. The bind holds the reviews lock as Python
// does, reading the pull request's rows again inside it.
import { readFileSync, realpathSync } from "node:fs";

import { AppendFailed } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { reviewWriter } from "../commands/review/review-append.ts";
import { underReviewsLock } from "../commands/review/reviews-lock.ts";
import type { Accepted } from "./receipt-lookup.ts";
import { action, type DispatchEnv, type DispatchResult, handled } from "./result.ts";
import { boundRow, checkRow, type Plan } from "./verdict-rows.ts";
import { requireFreshPull } from "./verdict-state.ts";

export function record(plan: Plan, accepted: Accepted, env: DispatchEnv): DispatchResult {
  const { ledger, assets, assetsPath, row } = accepted;
  const text = readFileSync(assetsPath, "utf8");
  const options = { env: env.env ?? {}, skillVersion: skillVersion() };
  const advice = plan.shadowed
    ? [`advisory: ${plan.subject.ref} (cap) current=distinct shadow=unresolved`]
    : [];
  const write = reviewWriter(ledger, { map: assets, text }, options);
  write.check();
  const [bound, checked] = [boundRow(plan), checkRow(plan)];
  const select = { events: ["select"] };
  const admit = (): undefined =>
    void requireFreshPull(ledger, row.run_id, plan.subject, undefined, select);
  try {
    underReviewsLock(realpathSync.native(ledger), undefined, () => {
      requireFreshPull(ledger, row.run_id, plan.subject, plan.budget);
      write(bound, admit);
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
    return handled(1, [...advice, "dispatch-check: ok", retry]);
  }
  return handled(0, [...advice, "dispatch-check: ok", action("none; dispatch verified")]);
}
