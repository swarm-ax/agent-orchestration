// `receipts.bind` and the `ok` row of `_dispatch_result`. The bind holds the reviews lock as Python
// does, reading the pull request's rows again inside it.
import { readFileSync, realpathSync } from "node:fs";

import { AppendFailed } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { reviewWriter } from "../commands/review/review-append.ts";
import { underReviewsLock } from "../commands/review/reviews-lock.ts";
import type { Accepted } from "./receipt-lookup.ts";
import { action, deferNow, type DispatchEnv, type DispatchResult, handled } from "./result.ts";
import { claimSlot } from "./verdict-final.ts";
import { boundRow, checkRow, type Plan } from "./verdict-rows.ts";
import { checkRetro, requireFreshPull, underRetroLock } from "./verdict-state.ts";

export function record(plan: Plan, accepted: Accepted, env: DispatchEnv): DispatchResult {
  const { ledger, assets, assetsPath, row } = accepted;
  const text = readFileSync(assetsPath, "utf8");
  const options = { env: env.env ?? {}, skillVersion: skillVersion() };
  const advice = plan.shadowed
    ? [`advisory: ${plan.subject.ref} (cap) current=distinct shadow=unresolved`]
    : [];
  if (plan.run === "") {
    const turn = action("pass the worker turn ID in --observed or with --worker-run");
    return handled(1, [...advice, turn]);
  }
  const write = reviewWriter(ledger, { map: assets, text }, options);
  write.check();
  const [bound, checked] = [boundRow(plan), checkRow(plan)];
  const select = { events: ["select"] };
  const admit = (): undefined => {
    requireFreshPull(ledger, row.run_id, plan.subject, undefined, select);
    if (plan.ancestry?.unchanged() === false) deferNow("Git ancestry changed during dispatch");
  };
  try {
    const real = realpathSync.native(ledger);
    underReviewsLock(real, undefined, () => {
      const { slot, subject, budget, now, role, bound: prior } = plan;
      if (role === "implementer") {
        requireFreshPull(ledger, row.run_id, subject, budget, {}, prior);
        underRetroLock(real, () => {
          checkRetro(ledger, subject.repo, subject.ref, assets);
          if (prior === undefined) write(bound, admit, undefined, undefined);
          return true;
        });
      } else if (prior !== undefined) {
        requireFreshPull(ledger, row.run_id, subject, budget, {}, prior);
      } else {
        let claim;
        if (slot === undefined) requireFreshPull(ledger, row.run_id, subject, budget);
        else claim = claimSlot(ledger, row.run_id, subject, budget, slot, now).claim;
        write(bound, admit, undefined, claim);
      }
      return true;
    });
  } catch (error) {
    if (!(error instanceof AppendFailed)) throw error;
    return handled(1, [action("restore ledger access and rerun dispatch-check")]);
  }
  const { missing } = plan.settings;
  const isOk = missing.length === 0;
  const status = isOk ? "dispatch-check: ok" : `dispatch-check: unverified (${missing.join(", ")})`;
  try {
    write(checked, () => undefined);
  } catch {
    const retry = action("restore ledger access and rerun the same check");
    return handled(1, [...advice, status, retry]);
  }
  if (!isOk) {
    const extra = plan.advisory === undefined ? [] : [plan.advisory];
    return handled(0, [
      ...advice,
      status,
      ...extra,
      action("record the unverified settings in the report"),
    ]);
  }
  return handled(0, [...advice, status, action("none; dispatch verified")]);
}
