// Round numbering and the outcome of a recorded review row: numbered_rounds and ordinary_budget in
// orch_review_cap.py, _review_outcome and _valid_finding_classes in orch_review_policy.py, and
// enabled in orch_review_correction.py, which the land-check preflight reads too.
import { isMap, projectedCounts, truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import {
  REVIEW_CAP_BLOCKING_CLASSES,
  REVIEW_FINDING_CLASSES,
  REVIEW_NONBLOCKING_CLASSES,
  REVIEW_RESULTS,
} from "./report.ts";
import { PythonRaises } from "./values.ts";

/** The `_review_options` keys these rules read. */
export interface ReviewOptions {
  readonly max_rounds: number;
  readonly stop_on_regression: boolean;
  readonly after_cap_blocking: readonly string[];
  readonly block_followups_before_cap?: boolean | undefined;
  readonly round_counting?: string | undefined;
  readonly block_other_in_delta?: unknown;
}

/** `correction.enabled`: a final review after the cap, then one post-cap fix review. */
export function correctionEnabled(options: Row): boolean {
  return options.on_cap === "final-review" && options.post_cap_fix_review === "once";
}

export type ReviewOutcome = "clean" | "nonblocking" | "continue" | "classify" | "redesign";
export interface OrdinaryBudget {
  readonly count: number;
  readonly remaining: number;
  readonly capped: boolean;
}

/** Python `==` with 0 or 1, where `False == 0` and `True == 1`. */
const equals = (value: unknown, number: 0 | 1): boolean =>
  value === number || value === (number === 1);

function patchKey(row: Row): string | undefined {
  const patch = truthy(row.patch_id) ? row.patch_id : row.budget_key;
  return typeof patch === "string" && patch !== "" ? patch : undefined;
}

/** `numbered_rounds`: the ordinary round count after each row, in ledger order. */
export function numberedRounds(
  rows: readonly Row[],
  options: Pick<ReviewOptions, "round_counting">,
): number[] {
  const counts: number[] = [];
  let previous: string | undefined;
  let count = 0;
  for (const row of rows) {
    if (!truthy(row.cap_decision)) {
      const patch = patchKey(row);
      const hygiene = row.hygiene_delta === true && equals(row.charge_v1, 0);
      const fresh = patch !== previous && row.preserved_from !== previous;
      const charged = options.round_counting === "review" || equals(row.charge_v1, 1);
      if (!hygiene && (charged || previous === undefined || patch === undefined || fresh)) count++;
      if (!hygiene) previous = patch;
    }
    counts.push(count);
  }
  return counts;
}

/** `numberedRounds` with each row counted among the rows of its `refs` entry (#1716): one ref when none. */
export function refRounds(
  rows: readonly Row[],
  refs: readonly unknown[],
  options: Pick<ReviewOptions, "round_counting">,
): number[] {
  const groups = new Map<unknown, number[]>();
  for (const index of rows.keys())
    groups.set(refs[index], [...(groups.get(refs[index]) ?? []), index]);
  const counts: number[] = [];
  for (const indexes of groups.values()) {
    const rounds = numberedRounds(
      indexes.map((index) => rows[index] ?? {}),
      options,
    );
    for (const [at, index] of indexes.entries()) counts[index] = rounds[at] ?? 0;
  }
  return counts;
}

/** `ordinary_budget`: the rounds left before the cap; a limit below one asks for a policy repair. */
export function ordinaryBudget(
  rows: readonly Row[],
  options: Pick<ReviewOptions, "max_rounds" | "round_counting">,
): OrdinaryBudget {
  const count = numberedRounds(rows, { round_counting: options.round_counting }).at(-1) ?? 0;
  const limit: unknown = options.max_rounds;
  if (typeof limit !== "number" || !Number.isInteger(limit))
    throw new PythonRaises("invalid gate fact: limit");
  if (limit < 1) throw new Error("repair Review-options.max_rounds and retry");
  const remaining = Math.max(0, limit - count);
  return { count, remaining, capped: remaining === 0 };
}

/** `_valid_finding_classes`: known classes with counts from 1 to 2**31-1. */
export function validFindingClasses(counts: unknown): counts is Record<string, number> {
  if (!isMap(counts)) return false;
  const entries = Object.entries(counts);
  return (
    entries.length > 0 &&
    entries.every(
      ([kind, count]) =>
        REVIEW_FINDING_CLASSES.some((known) => known === kind) &&
        Number.isInteger(count) &&
        Number(count) >= 1 &&
        Number(count) <= 2 ** 31 - 1,
    )
  );
}

/** The rules after the verdict-level ones: classify an empty capped round, else weigh the classes. */
function classified(record: Row, counts: unknown, atCap: boolean, options: ReviewOptions) {
  if (
    !REVIEW_RESULTS.some((known) => known === record.result) ||
    !Object.hasOwn(record, "finding_classes")
  )
    return undefined;
  if (atCap && (counts === null || counts === undefined || (isMap(counts) && !truthy(counts))))
    return "classify";
  if (
    !validFindingClasses(counts) ||
    options.after_cap_blocking.some((kind) => Object.hasOwn(counts, kind))
  )
    return undefined;
  const followUps = Object.keys(counts).every((kind) =>
    REVIEW_NONBLOCKING_CLASSES.some((known) => known === kind),
  );
  const early =
    record.result === "findings" && options.block_followups_before_cap !== true && followUps;
  return atCap || early ? "nonblocking" : undefined;
}

/** `_review_outcome(record, rounds, options)`; `_cap_round` on the row replaces `rounds`. */
export function reviewOutcome(record: Row, rounds: number, options: ReviewOptions): ReviewOutcome {
  const result = record.result;
  const counts = projectedCounts(record, options);
  const blocking =
    isMap(counts) && REVIEW_CAP_BLOCKING_CLASSES.some((kind) => Object.hasOwn(counts, kind));
  const final = record.cap_decision;
  if (final === "close-and-redesign" || record.carb_decision === "redesign-required")
    return "redesign";
  if (final === "land") return blocking ? "redesign" : "clean";
  if (result === "design-gap" || (result === "regression" && options.stop_on_regression))
    return "redesign";
  const round = Object.hasOwn(record, "_cap_round") ? record._cap_round : rounds;
  if (typeof round !== "number") throw new TypeError("_cap_round is not a number");
  const atCap = round >= options.max_rounds;
  if (blocking) return atCap ? "redesign" : "continue";
  if (result === "clean") {
    if (truthy(counts) && options.block_followups_before_cap === true && !atCap) return "continue";
    return truthy(counts) ? "nonblocking" : "clean";
  }
  return classified(record, counts, atCap, options) ?? (atCap ? "redesign" : "continue");
}
