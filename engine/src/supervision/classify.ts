// Per-assignment classification of the all-plans tick: `_conversation_classification` and
// `_conversation_observations` in skills/agent-orchestration/scripts/orch_snapshot.py, plus the
// #498 self-assignment rule (the plan owner's own thread is never an unreported child).
import { pythonRegex } from "../parity/regex.ts";
import { parseStatePrefixes, stateKind, type StatePrefixes } from "../plan-catalog/states.ts";
import type {
  Classification,
  ConversationRow,
  EvaluatorInput,
  Observation,
  PlanInput,
  PlanItemInput,
  StallLimits,
} from "./model.ts";
import { reservedItems, withReserved } from "./plans.ts";
import { append, filled, own, parseInstant, type Instant } from "./text.ts";

const ITEM_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
const MINUTE_MICROS = 60_000_000;

export function stallLimit(stall: StallLimits, workType: string | undefined): number {
  return own(stall.byWorkType, workType ?? "implementer") ?? stall.minutes;
}

export function classify(row: ConversationRow, stall: StallLimits, now: Instant): Classification {
  const activity = parseInstant(row.last_activity_at);
  const limit = stallLimit(stall, row.work_type);
  const overdue = activity !== undefined && now.micros - activity.micros >= limit * MINUTE_MICROS;
  const outcome = row.last_run_outcome;
  if (filled(row.wait_kind) || row.status === "waiting" || row.status === "queued")
    return "healthy";
  if (row.status === "unknown") return "unobserved";
  if (row.status === "running") return overdue ? "slow" : "healthy";
  if (outcome === "cancelled") return outcome;
  if (row.pending_background_work !== true) {
    if (outcome === "failed" || outcome === "interrupted" || outcome === "quota") return outcome;
    if (outcome === "completed") return "finished-unreported";
  }
  if (activity === undefined) return "unobserved";
  return overdue ? "stalled" : "healthy";
}

/** `_active_conversation_items`: unique, owner-free, in-progress items with a valid ID. */
export function activeItems(
  plan: PlanInput,
  prefixes: StatePrefixes = parseStatePrefixes(undefined),
): PlanItemInput[] {
  const counts = new Map<string, number>();
  for (const item of plan.items) counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
  return plan.items.filter(
    (item) =>
      !item.needs &&
      ITEM_ID.test(item.id) &&
      counts.get(item.id) === 1 &&
      stateKind(item.state, prefixes) === "in-progress",
  );
}

function buildDepGraph(items: readonly PlanItemInput[]) {
  const after = new Map<string, string[]>();
  const dependents = new Map<string, string[]>();
  const waiting = new Map<string, number>();
  const byId = new Map<string, PlanItemInput>();
  for (const row of items) {
    byId.set(row.id, row);
    after.set(row.id, [...(row.after ?? [])]);
    dependents.set(row.id, []);
    waiting.set(row.id, 0);
  }
  for (const row of items) {
    const known = new Set((row.after ?? []).filter((dep) => after.has(dep)));
    waiting.set(row.id, known.size);
    for (const dep of known) dependents.get(dep)?.push(row.id);
  }
  return { after, dependents, waiting, byId };
}

function isBlockedLocally(item: PlanItemInput | undefined, deps: readonly string[], kind?: string) {
  return (
    item === undefined ||
    item.needs ||
    !ITEM_ID.test(item.id) ||
    kind === undefined ||
    kind === "needs-owner" ||
    kind === "blocked" ||
    new Set(deps).size !== deps.length
  );
}

/**
 * Prerequisite-first Kahn pass matching `plan-catalog/ready.ts` and `orch.py item ready`.
 * Returns ready item IDs in Markdown row order (not critical-height order as Python does).
 */
export function readyItemIds(
  plan: PlanInput,
  prefixes: StatePrefixes = parseStatePrefixes(undefined),
): string[] {
  if (plan.dispatchUnreadable === true || plan.planHeld === true) return [];
  const { after, dependents, waiting, byId } = buildDepGraph(plan.items);
  const reserved = new Set(plan.reserved ?? []);
  const queue = plan.items.filter((row) => (waiting.get(row.id) ?? 0) === 0).map((row) => row.id);
  const finished = new Set<string>();
  const ready = new Set<string>();
  for (const id of queue) {
    const item = byId.get(id);
    const deps = after.get(id) ?? [];
    const kind = item === undefined ? undefined : stateKind(item.state, prefixes);
    if (!isBlockedLocally(item, deps, kind) && deps.every((dep) => finished.has(dep))) {
      if (kind === "done") finished.add(id);
      else if (kind === "pending" && item?.held !== true && !reserved.has(id)) ready.add(id);
    }
    for (const next of dependents.get(id) ?? []) {
      const left = (waiting.get(next) ?? 1) - 1;
      waiting.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  return plan.items.filter((row) => ready.has(row.id)).map((row) => row.id);
}

/** Lazy `readyItemIds` that reads `<planPath>.dispatch.json` only when called. */
export function readyItemIdsForPath(
  plan: PlanInput,
  planPath: string,
  prefixes: StatePrefixes = parseStatePrefixes(undefined),
): string[] {
  return readyItemIds(withReserved(plan, reservedItems(planPath)), prefixes);
}

interface Context {
  input: EvaluatorInput;
  threads: ReadonlyMap<string, ConversationRow>;
  prefixes: StatePrefixes;
  now: Instant;
}

function kindOf(
  context: Context,
  thread: ConversationRow | undefined,
  tid: string | null,
  assigned: string | undefined,
): Classification {
  const listing = context.input.listing ?? {};
  if (thread !== undefined) return classify(thread, context.input.stall, context.now);
  if (tid === null) return "no-thread";
  const open = listing.coverage === "open" && filled(listing.harness);
  return open && assigned === listing.harness ? "not open" : "unobserved";
}

function assignment(
  context: Context,
  plan: PlanInput,
  item: PlanItemInput,
  tid: string | null,
): Observation {
  const listing = context.input.listing ?? {};
  const assigned = tid === null ? undefined : own(item.thread_harnesses, tid);
  const found = tid === null ? undefined : context.threads.get(tid);
  const observed =
    found !== undefined && Object.hasOwn(found, "harness") ? found.harness : listing.harness;
  const thread = filled(assigned) && filled(observed) && assigned !== observed ? undefined : found;
  const kind = kindOf(context, thread, tid, assigned);
  // #498: the plan owner's own finished thread has no child result to collect.
  const classification =
    kind === "finished-unreported" && tid === plan.owner ? "self-assigned" : kind;
  const harness = filled(assigned) ? assigned : thread !== undefined ? observed : undefined;
  const reset = thread === undefined ? undefined : parseInstant(thread.reset_at);
  // One literal in the declared key order, so native builds enumerate keys as Node does.
  return {
    plan: plan.slug,
    item: item.id,
    thread: tid,
    owning_thread: plan.owner,
    classification,
    ...(filled(harness) ? { harness } : {}),
    ...(thread === undefined ? {} : { last_activity_at: thread.last_activity_at }),
    ...(classification === "quota" && reset !== undefined ? { reset_at: reset.iso } : {}),
    ...(classification === "stalled" && thread !== undefined
      ? { stall_minutes: stallLimit(context.input.stall, thread.work_type) }
      : {}),
  };
}

/** Observations in plan-slug order, and each owner's plan holds. */
export function observe(context: Context): {
  observations: Observation[];
  holds: Map<string | null, string[]>;
} {
  const observations: Observation[] = [];
  const holds = new Map<string | null, string[]>();
  const plans = [...context.input.plans].sort((a, b) =>
    a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0,
  );
  for (const plan of plans) {
    const items = activeItems(plan, context.prefixes);
    const planHolds = plan.holds ?? [];
    if (planHolds.length > 0) append(holds, plan.owner, planHolds);
    for (const item of items) {
      if (item.held === true) continue;
      // Built at its declared type: no empty-cell null ever lands in a string-only array.
      const tids: (string | null)[] = [];
      for (const tid of item.threads) if (!tids.includes(tid)) tids.push(tid);
      if (tids.length === 0) tids.push(null);
      for (const tid of tids) observations.push(assignment(context, plan, item, tid));
    }
  }
  return { observations, holds };
}

export type { Context };
