// The cap step of a reviewer turn: validate_new_round and recorded_ref (orch_review_cap.py), the
// repeated-turn branch of _record_review (orch_review_rounds.py) and require_coordinates
// (orch_cap_update.py). The ledger history, the correction cycle, the identity router, the PR
// coordinates, the final-review selection, the lineage start and the commands they print are
// injected hooks.
import { pyRepr } from "../../core/entry.ts";
import { checkFinalReview } from "./final-review.ts";
import type { CapCommand } from "./final-review.ts";
import { seededRound } from "./lineage-round.ts";
import type { LineageStart } from "./lineage-round.ts";
import { annotateRound, checkDivergence } from "./new-round.ts";
import type { HygieneDelta } from "./new-round.ts";
import { correctionEnabled, ordinaryBudget } from "./outcome.ts";
import type { OrdinaryBudget } from "./outcome.ts";
import { recordPatch } from "./patch.ts";
import type { PatchHooks } from "./patch.ts";
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { isCommitSha } from "./refs.ts";
import { runKey } from "./resolutions.ts";
import type { Retry } from "./resolutions.ts";
import { need, PythonRaises } from "./values.ts";

export const CORRECTION_DISABLED =
  "restore post_cap_fix_review to once and rerun land-check, or run review-round --cap --close-and-redesign";

/** The final range from `--base` and `--head`. */
export interface Coordinates {
  readonly base?: unknown;
  readonly head?: unknown;
}
/** `history(...)`: the ref's rounds, the cap decision, its final review and the cap rows read. */
export interface CapHistory {
  readonly rounds: readonly Row[];
  readonly decision: Row;
  readonly final: Row;
  readonly snapshots: readonly Row[];
}
/** `replay_cycle(...)`: the correction cycle's decision slot and its final review. */
export interface Cycle {
  readonly slot: Row;
  readonly final: Row;
}
export interface CapHooks {
  readonly retry: Retry;
  readonly capCommand: CapCommand;
  readonly patch: PatchHooks;
  readonly hygieneDelta: HygieneDelta;
  /** `_round_policy_dict(repo_dir, None, args)`: the policy annotate_round reads. */
  readonly roundPolicy: () => unknown;
  readonly history: () => CapHistory;
  /** `correction.policy(...)`: the options with the correction target applied, or why it holds. */
  readonly correctionPolicy: (options: Row) => Row | string;
  /** The identity router observes the decision; true when its last dedup slot is unresolved. */
  readonly unresolvedSlot: (activeAllow: boolean) => boolean;
  /** `correction.coordinates(...)`: why the PR range cannot be read, else undefined. */
  readonly prCoordinates: () => string | undefined;
  readonly capAction: (ref: unknown, repo: unknown, options: Row) => string;
  readonly replayCycle: (history: CapHistory, options: Row) => Cycle | string;
  /** `correction.validate(...)`: why the cycle's final review holds, else undefined. */
  readonly validateCycle: (row: Row, cycle: Cycle, options: Row) => string | undefined;
  /** `correction.accept_verdict(...)`: the fields it sets on the row, or why it refuses. */
  readonly acceptVerdict: (cycle: Cycle, row: Row, options: Row) => Row | string;
  /** `check_cap_rebase(...)`: the fields it sets on the row, or why it refuses. */
  readonly checkCapRebase: (row: Row, final: Row, rounds: readonly Row[]) => Row | string;
  readonly selectedReview: (row: Row, final: Row, options: Row) => boolean;
  readonly updatedRangeAction: (final: Row, base: unknown, head: unknown) => string;
  /** `_review_author_runs(..., roles=("implementer", "orchestrator"))` by cap ref key. */
  readonly capRuns: () => ReadonlySet<string>;
  /** LW1: `resolveLineageStart` for the PR's first round, read for its row; without it, or with no
   *  start, the round starts as Python's. */
  readonly lineageStart?: (row: Row) => LineageStart | undefined;
}
/**
 * The row to record and the history it was judged on (a correction cycle's slot and final). A first
 * round also returns its lineage start, which the pack input reuses (LW7).
 */
export type CapStep =
  | { readonly kind: "invalid"; readonly message: string }
  | {
      readonly kind: "cap";
      readonly row: Row;
      readonly seen: CapHistory;
      readonly start?: LineageStart;
    };

const invalid = (message: string): CapStep => ({ kind: "invalid", message });
const capped = (row: Row, seen: CapHistory, start?: LineageStart): CapStep =>
  start === undefined ? { kind: "cap", row, seen } : { kind: "cap", row, seen, start };

/** `recorded_ref`: a verified transfer's ref, else the decision's, else the last round's. */
export function recordedRef(rounds: readonly Row[], decision: Row, fallback: unknown): unknown {
  const transferred = rounds.find((row) => truthy(row._transferred));
  if (transferred) return transferred._transferred;
  if (truthy(decision.ref)) return decision.ref;
  const last = rounds.at(-1);
  return last === undefined ? fallback : need(last, "ref");
}

/** `require_coordinates`: the final range needs a full head SHA and a base. */
export function requireCoordinates(
  coordinates: Coordinates | undefined,
  row: Row,
  retry: Retry,
): string | undefined {
  if (coordinates === undefined)
    throw new PythonRaises("no final range coordinates", "AttributeError");
  const { base, head } = coordinates;
  // argparse gives a string or None; Python's (value or "").lower() fails on any other truthy value.
  if (head !== undefined && head !== null && typeof head !== "string")
    throw new PythonRaises("head is not a string", "AttributeError");
  if (!isCommitSha((head ?? "").toLowerCase())) {
    const rejected = typeof head === "string" ? pyRepr(head) : "missing";
    return `--head ${rejected}: pass --head with the full reviewed commit SHA and rerun review-round`;
  }
  return truthy(base) ? undefined : `record the complete final range with ${retry(row, [])}`;
}

/** `ordinary_budget`, or the policy repair it asks for. */
function budget(rounds: readonly Row[], options: Row): OrdinaryBudget | string {
  try {
    return ordinaryBudget(rounds, {
      max_rounds: options.max_rounds as number,
      round_counting:
        typeof options.round_counting === "string" ? options.round_counting : undefined,
    });
  } catch (error) {
    if (error instanceof TypeError || !(error instanceof Error)) throw error;
    return error.message;
  }
}

/** record_patch, annotate_round and (unless only probing a hygiene delta) check_divergence. */
function annotated(
  row: Row,
  earlier: readonly Row[],
  options: Row,
  ordinary: boolean,
  hooks: CapHooks,
  divergence = true,
): Row | string {
  const patched = recordPatch(row, earlier, ordinary, options, hooks.patch);
  if (patched.kind === "invalid") return patched.message;
  const fields = { ...row, ...patched.fields };
  const round = annotateRound(fields, earlier, hooks.roundPolicy(), ordinary, hooks.hygieneDelta);
  const next = { ...fields, ...round };
  return divergence ? { ...next, ...checkDivergence(next, earlier, options) } : next;
}

/** LW1-LW3: only the PR's first round reads the lineage store; later rounds build on its depth. */
function firstRoundStart(spent: OrdinaryBudget, hooks: CapHooks, row: Row) {
  return spent.count === 0 ? hooks.lineageStart?.(row) : undefined;
}

/** After the coordinates: the correction replay, the final-review decision and the author check. */
function decided(row: Row, seen: CapHistory, options: Row, hooks: CapHooks): CapStep {
  let { decision, final } = seen;
  let cycle: Cycle | undefined;
  if (decision.decision === "final-review") {
    if (correctionEnabled(options)) {
      const replayed = hooks.replayCycle(seen, options);
      if (typeof replayed === "string") return invalid(replayed);
      cycle = replayed;
      ({ slot: decision, final } = replayed);
      const held = truthy(final) ? undefined : hooks.validateCycle(row, replayed, options);
      if (held !== undefined) return invalid(held);
    } else if (truthy(decision.cap_v1)) return invalid(CORRECTION_DISABLED);
  }
  const closeRound = seen.rounds.findLast((r) => r.cap_decision === "close-and-redesign");
  if (closeRound !== undefined) final = closeRound;
  let next = row;
  if (decision.decision !== "close-and-redesign" && final.cap_decision === "land") {
    const rebased = hooks.checkCapRebase(next, final, seen.rounds);
    if (typeof rebased === "string") return invalid(rebased);
    next = { ...next, ...rebased };
    if (!hooks.selectedReview(next, final, options))
      return invalid(hooks.updatedRangeAction(final, need(next, "base"), need(next, "head")));
  } else {
    const verdict = checkFinalReview(next, decision, final, hooks.capCommand, hooks.retry);
    if (verdict.kind === "invalid") return verdict;
    next = { ...next, cap_decision: verdict.cap_decision };
    if (cycle) {
      const accepted = hooks.acceptVerdict(cycle, next, options);
      if (typeof accepted === "string") return invalid(accepted);
      const selection = Object.hasOwn(decision, "selection") ? decision.selection : null;
      next = { ...next, ...accepted, cap_cycle: need(decision, "cycle"), cap_selection: selection };
    }
  }
  const key = runKey(need(next, "run_id"));
  const authors = hooks.capRuns();
  if (key !== undefined && authors.has(key))
    return invalid(
      `run ${hooks.capCommand(need(next, "ref"), need(next, "repo"))} and record the independent reviewer run`,
    );
  return capped(next, { ...seen, decision, final });
}

/**
 * `validate_new_round`: a new round under the cap records its patch, depth and divergence; at the cap
 * only a hygiene delta records; after a cap decision the round is the final review of the pinned range.
 */
export function validateNewRound(
  row: Row,
  options: Row,
  coordinates: Coordinates | undefined,
  hooks: CapHooks,
): CapStep {
  const seen = hooks.history();
  const { rounds } = seen;
  const corrected = hooks.correctionPolicy(options);
  if (typeof corrected === "string") return invalid(corrected);
  const spent = budget(rounds, corrected);
  if (typeof spent === "string") return invalid(spent);
  const isDecided = truthy(seen.decision);
  const earlier = hooks.unresolvedSlot(isDecided || !spent.capped) ? [] : rounds;
  const last = !isDecided && !spent.capped && spent.count + 1 >= Number(corrected.max_rounds);
  if (correctionEnabled(corrected) && last) {
    const held = hooks.prCoordinates();
    if (held !== undefined) return invalid(held);
  }
  let next = row;
  let start: LineageStart | undefined;
  if (isDecided || !spent.capped) {
    start = isDecided ? undefined : firstRoundStart(spent, hooks, row);
    const recorded = annotated(seededRound(row, start), earlier, corrected, !isDecided, hooks);
    if (typeof recorded === "string") return invalid(recorded);
    next = recorded;
  } else {
    const probe = annotateRound(row, earlier, hooks.roundPolicy(), true, hooks.hygieneDelta);
    if (truthy({ ...row, ...probe }.hygiene_delta)) {
      const recorded = annotated(row, earlier, corrected, true, hooks, false);
      if (typeof recorded === "string") return invalid(recorded);
      return capped(recorded, seen);
    }
  }
  if (!isDecided) {
    if (!spent.capped) return capped(next, seen, start);
    const ref = recordedRef(rounds, seen.decision, need(row, "ref"));
    return invalid(hooks.capAction(ref, need(row, "repo"), corrected));
  }
  const missing = requireCoordinates(coordinates, next, hooks.retry);
  if (missing !== undefined) return invalid(missing);
  return decided(next, seen, corrected, hooks);
}

/**
 * The cap step of a turn: a new turn validates its round; a repeated turn replays its correction
 * cycle, or else rechecks divergence against the current rounds.
 */
export function capStep(
  previous: Row,
  effective: Row,
  options: Row,
  coordinates: Coordinates | undefined,
  hooks: CapHooks,
): CapStep {
  if (!truthy(previous)) return validateNewRound(effective, options, coordinates, hooks);
  const seen = hooks.history();
  let row = effective;
  if (truthy(previous.cap_cycle)) {
    const current = hooks.correctionPolicy(options);
    if (typeof current === "string") return invalid(current);
    if (!correctionEnabled(current)) return invalid(CORRECTION_DISABLED);
    const spent = budget(seen.rounds, current);
    if (typeof spent === "string") return invalid(spent);
    const cycle = hooks.replayCycle(seen, current);
    if (typeof cycle === "string") return invalid(cycle);
    const held = hooks.validateCycle(row, cycle, current);
    if (held !== undefined) return invalid(held);
  } else row = { ...row, ...checkDivergence(row, seen.rounds, options) };
  return capped(row, seen);
}
