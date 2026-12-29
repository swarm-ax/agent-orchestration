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
import { append, filled, own, parseInstant, type Instant } from "./text.ts";

const ITEM_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
const MINUTE_MICROS = 60_000_000;
const DEFAULT_EXTERNAL_WAIT_MINUTES = 15;
const SINGLE_ROW_EXTERNAL_WAIT_MINUTES = 20;
const RESUME_HOLD = pythonRegex(String.raw`\bresume\b`, "i");

function isPlanHold(holds: readonly string[] | undefined): boolean {
  return (holds ?? []).some((text) => text.startsWith("hold plan ") || RESUME_HOLD.test(text));
}

function readyItems(plan: PlanInput, prefixes: StatePrefixes): PlanItemInput[] {
  const byId = new Map(plan.items.map((item) => [item.id, item]));
  return plan.items.filter((item) => {
    if (item.held === true || item.needs || stateKind(item.state, prefixes) !== "pending")
      return false;
    return (item.after ?? []).every((depId) => {
      const dep = byId.get(depId);
      return dep !== undefined && stateKind(dep.state, prefixes) === "done";
    });
  });
}

function isWaitingExternal(row: ConversationRow | undefined, now: Instant, minutes: number) {
  if (row === undefined || row.status !== "waiting" || row.waiting_on !== "external") return false;
  const activity = parseInstant(row.last_activity_at);
  return (
    activity !== undefined &&
    now.micros >= activity.micros &&
    now.micros - activity.micros >= minutes * MINUTE_MICROS
  );
}

function ownPlanExternalWaits(
  context: Context,
  plans: readonly PlanInput[],
  baseMinutes: number,
  seen: Set<string>,
  owned: Set<string>,
): Observation[] {
  const observations: Observation[] = [];
  for (const plan of plans) {
    if (!filled(plan.owner)) continue;
    owned.add(plan.owner);
    if (isPlanHold(plan.holds) || seen.has(plan.owner)) continue;
    const row = context.threads.get(plan.owner);
    if (row === undefined || !isWaitingExternal(row, context.now, baseMinutes)) continue;
    const firstReady = readyItems(plan, context.prefixes)[0];
    if (firstReady === undefined) continue;
    seen.add(plan.owner);
    observations.push({
      plan: plan.slug,
      item: firstReady.id,
      thread: plan.owner,
      owning_thread: plan.owner,
      classification: "waiting-external",
      last_activity_at: row.last_activity_at,
      stall_minutes: baseMinutes,
    });
  }
  return observations;
}

function linkedExternalWaits(
  context: Context,
  plans: readonly PlanInput[],
  baseMinutes: number,
  seen: Set<string>,
  owned: ReadonlySet<string>,
): Observation[] {
  const linked = new Map<string, { plan: PlanInput; item: PlanItemInput }[]>();
  for (const plan of plans) {
    if (isPlanHold(plan.holds)) continue;
    for (const item of activeItems(plan, context.prefixes)) {
      if (item.held === true) continue;
      for (const tid of new Set(item.threads)) {
        if (!owned.has(tid)) append(linked, tid, [{ plan, item }]);
      }
    }
  }
  const observations: Observation[] = [];
  for (const [tid, rows] of Array.from(linked)) {
    const first = rows[0];
    if (seen.has(tid) || first === undefined) continue;
    const threshold =
      rows.length === 1 ? Math.max(baseMinutes, SINGLE_ROW_EXTERNAL_WAIT_MINUTES) : baseMinutes;
    const row = context.threads.get(tid);
    if (row === undefined || !isWaitingExternal(row, context.now, threshold)) continue;
    seen.add(tid);
    observations.push({
      plan: first.plan.slug,
      item: first.item.id,
      thread: tid,
      owning_thread: first.plan.owner,
      classification: "waiting-external",
      last_activity_at: row.last_activity_at,
      stall_minutes: threshold,
    });
  }
  return observations;
}

/** Advisory `waiting-external` observations for both own plans and coordinator-linked threads. */
function waitingExternalObservations(context: Context, plans: readonly PlanInput[]): Observation[] {
  const baseMinutes = context.input.externalWaitMinutes ?? DEFAULT_EXTERNAL_WAIT_MINUTES;
  if (baseMinutes <= 0 || context.input.hasAvailableProvider === false) return [];
  const seen = new Set<string>();
  const owned = new Set<string>();
  return [
    ...ownPlanExternalWaits(context, plans, baseMinutes, seen, owned),
    ...linkedExternalWaits(context, plans, baseMinutes, seen, owned),
  ];
}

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
  observations.push(...waitingExternalObservations(context, plans));
  return { observations, holds };
}

export type { Context };
