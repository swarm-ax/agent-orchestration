// What a reviewer `select` decides before it reads the ledger whole, which is most of what a
// deferred call would otherwise pay for. It only defers, on what the holds would defer on anyway.
import type { SelectInputs } from "./select-journal.ts";
export type { SelectInputs };

import { requireNoOwnerDecision } from "./owner-answer.ts";
import { type HeldCall, type HeldItem, heldItem, selectHold } from "./select-holds.ts";
import { checkSelectionPlan } from "./selection-plan.ts";
export { selectHold };
export { prepareRange } from "./select-range.ts";
export type { ReviewRange } from "./argv.ts";
import { loadSelectHost, type SelectHost } from "./select-host.ts";
import type { RoutingEnv } from "./types.ts";

export function loadHeldHost(
  call: HeldCall & { inputs: SelectInputs; plan?: string | undefined },
  env: RoutingEnv,
): { host: SelectHost; at: HeldItem | undefined } {
  let at: HeldItem | undefined;
  const host = loadSelectHost(
    env,
    call.repoDir ?? "",
    (early) => {
      if (call.plan !== undefined) {
        const checkedPlan = checkSelectionPlan(early, env, call.plan, call.ref);
        at = heldItem({ ...call, checkedPlan }, early, env);
        return;
      }
      requireNoOwnerDecision(early, call.ref);
      at = heldItem(call, early, env);
    },
    { inputs: call.inputs },
  );
  return { host, at };
}
