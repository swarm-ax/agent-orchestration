// The annotations a new review round records: annotate_round (lineage depth, hygiene delta) and
// check_divergence (the CARB circuit breaker), from orch_review_carb.py. Each returns the fields
// Python sets on the row.
import { evaluateConvergence } from "../../review-budget/entry.ts";
import { hasFullCoverage } from "./coverage.ts";
import { isMap, truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { asPython } from "./python-rule.ts";
import { Defer } from "./report-text.ts";
import { sameRun } from "./resolutions.ts";
import { PythonRaises, hashKey } from "./values.ts";

/** `is_hygiene_delta(root, base, head, policy)`: every changed path is a hygiene path. */
export type HygieneDelta = (base: unknown, head: unknown) => boolean;

const DIVERGENCE_BLOCKING = new Set(
  "regression-vs-base security data-loss false-pass hang ci-fail".split(" "),
);
const isInt = (value: unknown): value is number => Number.isInteger(value);
const patchSlots = (rows: readonly unknown[]) =>
  new Set(
    rows
      .filter((row): row is Row => isMap(row) && truthy(row.patch_id))
      .map((row) => hashKey(row.patch_id)),
  );
const seenPatch = (row: Row, slots: ReadonlySet<string>) =>
  truthy(row.patch_id) && slots.has(hashKey(row.patch_id));

function lineageDepth(row: Row, earlier: readonly unknown[]): number {
  const prior = earlier.filter(
    (other): other is Row =>
      isMap(other) &&
      !truthy(other.cap_decision) &&
      (Object.hasOwn(other, "event") ? other.event : "review-round") === "review-round",
  );
  const deepest = prior.reduce<number>((most, other) => {
    const depth = other.lineage_depth;
    return isInt(depth) && depth > most ? depth : most;
  }, 0);
  const samePatch = seenPatch(row, patchSlots(prior));
  if (row.scope === "merge-resolution") return 0;
  if (truthy(row.resolves) && !samePatch) return deepest + 1;
  if (truthy(row.delta_from) || row.scope === "range-diff") return Math.max(deepest, 1);
  return deepest;
}

/**
 * `annotate_round`: an ordinary round without a recorded depth takes one past its earlier rounds, and a
 * clean-tree delta of hygiene paths (per the resolved policy's `Review-options.hygiene_paths`) charges
 * no round.
 */
function annotate(
  row: unknown,
  earlier: readonly unknown[],
  policy: unknown,
  ordinary: boolean,
  isHygieneDelta: HygieneDelta,
): Row {
  if (!isMap(row) || truthy(row.cap_decision)) return {};
  const fields: Record<string, unknown> = {};
  const recorded = row.lineage_depth;
  if (ordinary && !(isInt(recorded) && recorded >= 1)) {
    const depth = lineageDepth(row, earlier);
    if (depth >= 1) fields.lineage_depth = depth;
  }
  if (!isMap(policy)) throw new PythonRaises("the round policy is not a map", "AttributeError");
  const options = isMap(policy["Review-options"]) ? policy["Review-options"] : {};
  const base = truthy(row.delta_from) ? row.delta_from : row.base;
  if (
    ordinary &&
    row.dirty === false &&
    truthy(options.hygiene_paths) &&
    truthy(base) &&
    truthy(row.head) &&
    isHygieneDelta(base, row.head)
  )
    Object.assign(fields, { hygiene_delta: true, charge_v1: 0 });
  return fields;
}
export const annotateRound = asPython(annotate, 4);

/** `_blocking_count`: the positive integer counts of hard-blocking classes, or none without counts. */
function blockingCount(row: Row): number | undefined {
  const classes = row.finding_classes;
  if (!isMap(classes) || Object.keys(classes).length === 0) return undefined;
  let total = 0;
  for (const [kind, count] of Object.entries(classes))
    if (DIVERGENCE_BLOCKING.has(kind) && isInt(count) && count > 0) total += count;
  // The counts are positive safe ints, so a partial sum past 2**53 leaves the total past it too.
  if (!Number.isSafeInteger(total)) throw new Defer("a blocking count past 2**53");
  return total;
}

/** The blocking count of each earlier round, one slot per patch (the larger when both are positive). */
function priorCounts(prior: readonly unknown[]): number[] {
  const counts: number[] = [];
  const slots = new Map<string, number>();
  for (const other of prior) {
    if (!isMap(other) || truthy(other.cap_decision)) continue;
    const count = other.result === "clean" ? 0 : blockingCount(other);
    if (count === undefined) continue;
    const patch = truthy(other.patch_id) ? hashKey(other.patch_id) : undefined;
    const slot = patch === undefined ? undefined : slots.get(patch);
    if (slot === undefined) {
      if (patch !== undefined) slots.set(patch, counts.length);
      counts.push(count);
      continue;
    }
    const old = counts[slot] ?? 0;
    counts[slot] = count > 0 && old > 0 ? Math.max(old, count) : count;
  }
  return counts;
}

/** `options.get("max_rounds", 3)` as Python's `max(max_rounds, floor)` takes it. */
function maxRounds(options: Row, floor: number): number {
  const value = Object.hasOwn(options, "max_rounds") ? options.max_rounds : 3;
  if (typeof value !== "number" && typeof value !== "boolean")
    throw new PythonRaises("max_rounds is not a number");
  return Math.max(Number(value), floor);
}

/**
 * `check_divergence`: a findings round whose hard-blocking count does not fall for the second round in
 * a row, or a design gap, records the CARB redesign decision.
 */
function divergence(row: unknown, earlier: readonly unknown[], options: Row): Row {
  if (!isMap(row) || truthy(row.cap_decision) || row.result === "clean") return {};
  const current = blockingCount(row);
  if (current === undefined || current === 0) return {};
  let prior = earlier;
  if (row.run_id !== undefined && row.run_id !== null) {
    const at = earlier.findIndex((other) => isMap(other) && sameRun(other.run_id, row.run_id));
    if (at >= 0) prior = earlier.slice(0, at);
  }
  if (seenPatch(row, patchSlots(prior))) return {};
  const counts = priorCounts(prior);
  const last = counts.at(-1);
  if (last === undefined) return {};
  let streak = 0;
  for (let at = 1; at < counts.length; at++) {
    const [previous, next] = [counts[at - 1] ?? 0, counts[at] ?? 0];
    streak = next >= previous && next > 0 ? streak + 1 : 0;
  }
  const decision = evaluateConvergence({
    state: "ordinary",
    round: counts.length + 1,
    maxRounds: maxRounds(options, counts.length + 2),
    verdict: "findings",
    isDelta: truthy(row.delta_from),
    hardBlocking: current,
    resolvedBlocking: current >= last ? 0 : last - current,
    newBlocking: current >= last ? current : 0,
    consecutiveDivergingRounds: streak,
    designGap: row.result === "design-gap",
    surgicalSlotsRemaining: 1,
    patchProdLoc: 0,
  });
  return decision.action === "redesign-required"
    ? { carb_decision: "redesign-required", carb_state: decision.nextState }
    : {};
}
export const checkDivergence = asPython(divergence, 3);

/** `delta_blocks_cap_landing` (orch_review_carb.py:377-385): true if `last` is an unverified delta
 *  that blocks landing at cap. */
export function deltaBlocksCapLanding(
  last: Row,
  rounds: readonly Row[],
  observed: readonly [unknown, unknown],
): boolean {
  if (!truthy(last.delta_from)) return false;
  if (
    !truthy(observed[0]) ||
    !truthy(observed[1]) ||
    last.dirty !== false ||
    last.result !== "clean"
  )
    return true;
  const pairs = rounds.map((row, index): readonly [unknown, Row] => [index, row]);
  return !hasFullCoverage(pairs, observed[0], observed[1], { verifiedRangeDiffs: true });
}
