// Per-assignment classification of the all-plans tick: `_conversation_classification` and
// `_conversation_observations` in skills/agent-orchestration/scripts/orch_snapshot.py, plus the
// #498 self-assignment rule (the plan owner's own thread is never an unreported child).
import { pythonRegex } from "../parity/regex.ts";
import { stateKind, type StatePrefixes } from "../plan-catalog/states.ts";
import type {
  Classification,
  ConversationRow,
  EvaluatorInput,
  Observation,
  PlanInput,
  PlanItemInput,
  StallLimits,
} from "./model.ts";
import { filled, parseInstant, type Instant } from "./text.ts";

const ITEM_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
const MINUTE_MICROS = 60_000_000;

export function stallLimit(stall: StallLimits, workType: string | undefined): number {
  return stall.byWorkType?.[workType ?? "implementer"] ?? stall.minutes;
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
function activeItems(plan: PlanInput, prefixes: StatePrefixes): PlanItemInput[] {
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
  const assigned = tid === null ? undefined : item.thread_harnesses?.[tid];
  const found = tid === null ? undefined : context.threads.get(tid);
  const observed = found !== undefined && "harness" in found ? found.harness : listing.harness;
  const thread = filled(assigned) && filled(observed) && assigned !== observed ? undefined : found;
  const kind = kindOf(context, thread, tid, assigned);
  const record: Observation = {
    plan: plan.slug,
    item: item.id,
    thread: tid,
    owning_thread: plan.owner,
    // #498: the plan owner's own finished thread has no child result to collect.
    classification: kind === "finished-unreported" && tid === plan.owner ? "self-assigned" : kind,
  };
  const harness = filled(assigned) ? assigned : thread !== undefined ? observed : undefined;
  if (filled(harness)) record.harness = harness;
  if (thread === undefined) return record;
  record.last_activity_at = thread.last_activity_at;
  const reset = parseInstant(thread.reset_at);
  if (record.classification === "quota" && reset !== undefined) record.reset_at = reset.iso;
  if (record.classification === "stalled")
    record.stall_minutes = stallLimit(context.input.stall, thread.work_type);
  return record;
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
    if (planHolds.length > 0)
      holds.set(plan.owner, [...(holds.get(plan.owner) ?? []), ...planHolds]);
    for (const item of items) {
      if (item.held === true) continue;
      const tids = item.threads.length > 0 ? [...new Set(item.threads)] : [null];
      for (const tid of tids) observations.push(assignment(context, plan, item, tid));
    }
  }
  return { observations, holds };
}

export type { Context };
