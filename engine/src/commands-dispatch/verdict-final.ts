// The dispatch of a final review whose range the `review-cap` decision pins, with
// `post_cap_fix_review` off: `claim_final_range` and the row it binds beside the receipt, or its
// replay. A range that moved is Python's, and so is a corrected-candidate cycle
// (`post_cap_fix_review: once`) without its verdict.
import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import { sameRun } from "../commands/review/resolutions.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";
import { targetCorrection } from "./verdict-correction.ts";
import { claimedSlot, requireExactTurns } from "./verdict-final-bound.ts";
import { recordedCycle, type Source as Assets, type Target } from "./verdict-final-cycle.ts";
import { budgetHistory, type BudgetOptions, capped } from "./verdict-holds.ts";
import { finalRange, type Slot } from "./verdict-range.ts";
import { markShadow, type Plan } from "./verdict-rows.ts";
import { requireFreshPull, scanItem, type BoundGuard, type Source } from "./verdict-state.ts";

export { unprovenForeignPull } from "./verdict-foreign.ts";
export { otherRef } from "./verdict-other-ref.ts";
export { ownPolicy } from "./verdict-subject.ts";
export { mismatchedImplementerRange, rangeRetry } from "./verdict-implementer-range.ts";
export { finalCheckout, finalFlags, requireKeptBase } from "./verdict-range.ts";

type Subject = Parameters<typeof scanItem>[2];

// The fields `ranking_rows` keeps of a `review-cap` row, in its order.
const CAP_FIELDS = (
  "event repo ref ref_identity ts exact_run " +
  "decision base head worker_run selection cycle cap_v1 spend_run candidate fix_origin"
).split(" ");

const text = (value: unknown): string => (typeof value === "string" ? value : "");

export type FinalCall = {
  args: ReturnType<typeof readArgs>;
  accepted: Assets;
  env: DispatchEnv;
  slot: Slot | undefined;
  /** The target, when its policy turns the correction cycle on. */
  once?: Target;
};
export type FinalHistory = Pick<Plan, "claim" | "stop"> & { shadowed: boolean; rounds: PyObject[] };

function claimRow(
  last: PyObject,
  slot: Slot,
  cycle: string,
  now: string,
  shadowed: boolean,
): Plan["claim"] {
  const claim = new Map<string, PyJson>(
    CAP_FIELDS.filter((key) => last.has(key)).map((key) => [key, last.get(key) as PyJson]),
  );
  const bound = {
    cycle,
    selection: slot.selection || null,
    worker_run: slot.run,
    exact_run: true,
    ts: now,
  };
  for (const [key, value] of Object.entries(bound)) claim.set(key, value);
  if (shadowed) markShadow(claim);
  return claim as unknown as Plan["claim"];
}

const latestCap = (caps: readonly PyObject[]): PyObject | undefined =>
  caps.find((row) => row.get("decision") === "close-and-redesign") ?? caps.at(-1);

/** The `review-cap` row that claims the final review, evaluated on preloaded entries, when its
 * decision is unbound and pins this range. A used slot gives a stop, or nothing to claim. */
function claimSlot(
  entries: Iterable<Source>,
  run: unknown,
  subject: Subject,
  budget: BudgetOptions,
  call: FinalCall & { slot: Slot },
  now: string,
  prior: BoundGuard | undefined,
): FinalHistory {
  const { slot, once } = call;
  const caps: PyObject[] = [];
  const { rounds, round, other } = scanItem(entries, run, subject, caps, true, prior);
  const { repo, ref } = subject;
  if (once !== undefined) {
    if (round || other || slot.run === "") deferNow("the correction cycle needs Python");
    requireExactTurns(rounds, slot.run);
    const history = { caps, rounds, repo, ref };
    const stop = recordedCycle(once, slot, history, call.accepted, call.env);
    return { shadowed: false, rounds, stop };
  }
  // Python validates the rounds whatever their count; the decision, not the count, admits.
  capped(rounds, { repo, ref }, budget);
  requireExactTurns(rounds, slot.run);
  const used = (row: PyObject): boolean => {
    const turn = text(row.get("run_id"));
    return row.has("cap_decision") || (slot.run !== "" && sameRun(turn, slot.run));
  };
  const last = latestCap(caps) ?? deferNow("no review-cap decision");
  if (caps.some((row) => row.has("cap_v1"))) deferNow("a correction cycle");
  if (last.get("decision") !== "final-review") deferNow("the cap decided otherwise");
  if (last.get("base") !== slot.base || last.get("head") !== slot.head)
    deferNow("the decision pins another range");
  const cycle = text(last.get("cycle")) || text(last.get("ts"));
  if (cycle === "") deferNow("a decision without its cycle");
  if (prior !== undefined || last.has("worker_run") || last.has("selection")) {
    // A shadowed history marks the rows, and a missing turn is reported before the slot.
    if (round || slot.run === "") deferNow("the final review is bound");
    const history = budgetHistory(rounds, { repo, ref });
    const stop = claimedSlot(last, history, call, repo, prior !== undefined);
    return { shadowed: false, rounds, stop };
  }
  if (rounds.some(used)) deferNow("a round used the final review or the turn");
  return { claim: claimRow(last, slot, cycle, now, round), shadowed: round, rounds };
}

/** The final review a dispatch of `run` would claim, and the target of a correction cycle. */
export function finalSlot(
  args: ReturnType<typeof readArgs>,
  run: string,
  accepted: FinalCall["accepted"],
  env: DispatchEnv,
  ancestryTip?: { value?: string },
): FinalCall {
  const range = finalRange(args);
  if (range === undefined) return { args, accepted, env, slot: undefined };
  const { tip, once } = targetCorrection(accepted.assets, env, args);
  if (ancestryTip !== undefined && tip !== undefined) ancestryTip.value = tip;
  const slot = { ...range, run, selection: flagValue(args, "--selection") ?? "" };
  return { args, accepted, env, slot, ...(once === undefined ? {} : { once }) };
}

/** The admission before the first byte: whether another repository's round shares the number,
 * plus any observed rounds and final-review claim computed on the preloaded view. */
export function shadowOf(
  entries: Iterable<Source>,
  run: unknown,
  subject: Subject,
  budget: BudgetOptions,
  call: FinalCall,
  now: string,
  bound?: BoundGuard,
): FinalHistory {
  const { slot } = call;
  if (slot !== undefined)
    return claimSlot(entries, run, subject, budget, { ...call, slot }, now, bound);
  // Without a budget: the caller turns a used-up cap into its hold.
  const { rounds, round } = requireFreshPull(entries, run, subject, undefined, bound);
  return { shadowed: round, rounds };
}
