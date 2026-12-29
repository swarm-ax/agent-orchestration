// The first dispatch of a final review whose range the `review-cap` decision pins, with
// `post_cap_fix_review` off: `claim_final_range` and the row it binds beside the receipt. The
// corrected-candidate cycle (`post_cap_fix_review: once`), a range that moved and a bound slot are
// Python's.
import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import type { Row } from "../commands/review/projection.ts";
import { sameRun } from "../commands/review/resolutions.ts";
import type { YamlMap } from "../core/entry.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";
import { requireNoCorrection } from "./verdict-correction.ts";
import { type BudgetOptions, capped } from "./verdict-holds.ts";
import { finalRange, type Slot } from "./verdict-range.ts";
import { markShadow } from "./verdict-rows.ts";
import { requireFreshPull, scanItem, type BoundGuard, type Source } from "./verdict-state.ts";

export { otherRef } from "./verdict-other-ref.ts";
export { mismatchedImplementerRange } from "./verdict-implementer-range.ts";
export { finalCheckout, finalFlags, requireKeptBase } from "./verdict-range.ts";

type Subject = Parameters<typeof scanItem>[2];

// The fields `ranking_rows` keeps of a `review-cap` row, in its order.
const CAP_FIELDS = (
  "event repo ref ref_identity ts exact_run " +
  "decision base head worker_run selection cycle cap_v1 spend_run candidate fix_origin"
).split(" ");

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The `review-cap` row that claims the final review, evaluated on preloaded entries. Its
 * decision must be unbound and pin this range, and no round may have used it or the turn. */
function claimSlot(
  entries: Iterable<Source>,
  run: unknown,
  subject: Subject,
  budget: BudgetOptions,
  slot: Slot,
  now: string,
): { claim: Row; shadowed: boolean; rounds: PyObject[] } {
  const caps: PyObject[] = [];
  const { rounds, round } = scanItem(entries, run, subject, caps, true);
  // Python validates the rounds whatever their count; the decision, not the count, admits.
  capped(rounds, { repo: subject.repo, ref: subject.ref }, budget);
  const used = (row: PyObject): boolean => {
    const turn = text(row.get("run_id"));
    if (turn.includes("%") || slot.run.includes("%")) deferNow("an encoded run ID");
    return row.has("cap_decision") || (slot.run !== "" && sameRun(turn, slot.run));
  };
  if (rounds.some(used)) deferNow("a round used the final review or the turn");
  const last = caps.at(-1) ?? deferNow("no review-cap decision");
  if (caps.some((row) => row.has("cap_v1"))) deferNow("a correction cycle");
  if (last.get("decision") !== "final-review") deferNow("the cap decided otherwise");
  if (last.get("base") !== slot.base || last.get("head") !== slot.head)
    deferNow("the decision pins another range");
  if (last.has("worker_run") || last.has("selection")) deferNow("the final review is bound");
  const cycle = text(last.get("cycle")) || text(last.get("ts"));
  if (cycle === "") deferNow("a decision without its cycle");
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
  if (round) markShadow(claim);
  return { claim: claim as unknown as Row, shadowed: round, rounds };
}

/** The final review a dispatch of `run` would claim, once the correction cycle is ruled out. */
export function finalSlot(
  args: ReturnType<typeof readArgs>,
  run: string,
  assets: YamlMap,
  env: DispatchEnv,
  ancestryTip?: { value?: string },
): Slot | undefined {
  const range = finalRange(args);
  if (range === undefined) return undefined;
  const tip = requireNoCorrection(assets, env, args);
  if (ancestryTip !== undefined && tip !== undefined) ancestryTip.value = tip;
  return { ...range, run, selection: flagValue(args, "--selection") ?? "" };
}

/** The admission before the first byte: whether another repository's round shares the number,
 * plus any observed rounds and final-review claim computed on the preloaded view. */
export function shadowOf(
  entries: Iterable<Source>,
  run: unknown,
  subject: Subject,
  budget: BudgetOptions,
  slot: Slot | undefined,
  now: string,
  bound?: BoundGuard,
): { shadowed: boolean; rounds: PyObject[]; claim?: Row } {
  if (slot !== undefined) return claimSlot(entries, run, subject, budget, slot, now);
  // Without a budget: the caller turns a used-up cap into its hold.
  const { rounds, round } = requireFreshPull(entries, run, subject, undefined, bound);
  return { shadowed: round, rounds };
}
