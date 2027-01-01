import { preference } from "../../core/assets.ts";
import { defer } from "../review/node-round-helpers.ts";
import * as ld from "./entry.ts";
import type { RC } from "./node-review-context.ts";

export function checkChainAdvice(
  a: ld.LandArgs,
  ref: string,
  assets: ld.LandingPolicy["approvalAssets"],
): boolean {
  if (preference(assets, "review.chain_plan") !== "advisory") return false;
  // Short and forge labels can require Python's identity cache even for --plan.
  if (
    ld.usesLandingForge(a) ||
    ld.optStr(a, "repo_name") !== undefined ||
    ld.optStr(a, "plan_ref") !== undefined ||
    a["ref"] !== ref ||
    !ld.isPlainRef(ref) ||
    ld.prNum(ref) !== null
  )
    defer("chain_plan advisory");
  return true;
}

// Evidence accumulates its output before returning. Register the reminder at
// the position after those lines, before hold() emits the recovery action.
// Explicit plans collect steps in their own gate and never print inline advice.
export function chainAdvice({ a, pre, pol }: RC): {
  callbacks: { reviewAdvisory?: (action: string, steps: readonly string[]) => void };
  flush: () => void;
} {
  const enabled = checkChainAdvice(a, pol.lp.ref, pre.assets);
  checkChainAdvice(a, pol.lp.ref, pol.lp.approvalAssets);
  let pending: readonly string[] | undefined;
  const collect = (_action: string, steps: readonly string[]) => {
    pending = steps;
  };
  const advise = pre.gate.planAdvice ?? (enabled ? collect : undefined);
  return {
    callbacks: advise ? { reviewAdvisory: advise } : {},
    flush: (): void => {
      if (pending === undefined) return;
      const reminder = ld.planReminder(pre.replay, pending);
      pre.gate.deferReminder(() => reminder.produce(), reminder.prefix);
    },
  };
}
