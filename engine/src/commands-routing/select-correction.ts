import { resolve } from "node:path";

import { capped, type BudgetOptions } from "../commands-dispatch/verdict-holds.ts";
import type { Target } from "../commands/landing/ports.ts";
import { capTargetOptions } from "../commands/landing/preflight.ts";
import { correctionEnabled } from "../commands/review/outcome.ts";
import { runKey } from "../commands/review/resolutions.ts";
import { reviewOptions } from "../commands/review/round-options.ts";
import type { SelectCorrection } from "./select-holds.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

/** The target controls the correction budget. The checkout still controls the legacy cap. */
export function selectCorrection(
  range: { final: boolean; base: string; head: string },
  target: Target,
  host: SelectHost,
  env: RoutingEnv,
): SelectCorrection | undefined {
  if (!range.final) return undefined;
  const options = capTargetOptions(host.assets, target, (policy) => {
    const review = policy["Review-options"];
    if (review !== null && typeof review === "object" && Object.hasOwn(review, "by_harness"))
      deferNow("scoped target review options");
    const active = reviewOptions({ map: host.assets, text: "" }, policy);
    if (correctionEnabled(active)) {
      const input = host.journal.readFile(resolve(env.cwd, env.assetsPath));
      if (input.kind !== "file") deferNow("review assets unavailable");
      reviewOptions(
        { map: host.assets, text: new TextDecoder("utf-8", { fatal: true }).decode(input.bytes) },
        policy,
      );
    }
    const { max_rounds, round_counting, on_cap, post_cap_fix_review } = active;
    if (typeof on_cap !== "string" || typeof post_cap_fix_review !== "string")
      return deferNow("final review correction policy");
    return { max_rounds, round_counting: round_counting ?? "patch", on_cap, post_cap_fix_review };
  });
  if (!correctionEnabled(options)) return undefined;
  const { max_rounds, round_counting, on_cap } = options;
  if (typeof max_rounds !== "number" || (round_counting !== "patch" && round_counting !== "review"))
    return deferNow("final review correction policy");
  const budget: BudgetOptions = { max_rounds, round_counting, on_cap };
  const pinned =
    target.fresh && !target.moved && target.tip === range.base && range.base !== range.head;
  return correctionHold(budget, pinned, host.journal);
}

/** Enter the legacy cap path only if Python would skip correction replay. */
function correctionHold(
  budget: BudgetOptions,
  pinned: boolean,
  journal: SelectHost["journal"],
): SelectCorrection {
  return (rounds, subject) => {
    if (!capped(rounds, subject, budget)) return undefined;
    // Replay checks the pinned range before the spend receipt. Without a valid receipt in
    // any admitted round, even after deduplication, replay must stop before reading reservations.
    if (
      pinned &&
      rounds.every(
        (row) =>
          runKey(row.get("run_id")) === undefined ||
          ["base", "head", "implementer"].some((field) => {
            const value = row.get(field);
            return value === undefined || value === null || value === "";
          }),
      )
    ) {
      if (!journal.verify()) deferNow("review inputs changed during select");
      return "restore the ordinary review that exhausted max_rounds with its full range and implementer, then retry";
    }
    return deferNow("final review correction policy");
  };
}
