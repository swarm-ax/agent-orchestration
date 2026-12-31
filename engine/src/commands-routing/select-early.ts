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
  call: HeldCall & { inputs: SelectInputs; runId?: string | undefined; plan?: string | undefined },
  env: RoutingEnv,
): { host: SelectHost; at: HeldItem | undefined } {
  let at: HeldItem | undefined;
  const harness = call.context?.harness ?? "";
  const host = loadSelectHost(
    env,
    call.repoDir ?? "",
    (early, checkoutUnwatched) => {
      if (call.plan !== undefined) checkSelectionPlan(early, env, call.plan, call.ref);
      else requireNoOwnerDecision(early, env, call.ref);
      at = heldItem(call, early, env, checkoutUnwatched);
    },
    {
      inputs: call.inputs,
      tracked: { harness, readOnly: call.trackedImplementer === true && call.runId === undefined },
    },
  );
  return { host, at };
}
