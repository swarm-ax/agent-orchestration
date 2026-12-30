// Deterministic all-plans tick: the claims and `action:` decisions of `_batch_tick` in
// skills/agent-orchestration/scripts/orch_tick.py, without I/O. Child-health summaries, tier
// actions, the worktree advisory and quality-claim rows stay with their own readers.
// Every decision is advisory: the evaluator never acts on a worker or a PR.
import { parseStatePrefixes } from "../plan-catalog/states.ts";
import { observe } from "./classify.ts";
import { ALERTS } from "./model.ts";
import type { Evaluation, EvaluatorInput, Observation, SelectedBlock } from "./model.ts";
import { consultsLocal, type TickSources } from "./sources.ts";
import {
  CAP,
  PLAN_LINE_MAX,
  append,
  filled,
  more,
  own,
  parseInstant,
  pyDumps,
  shellQuote,
  shown,
  width,
} from "./text.ts";

type Groups = Map<string | null, Map<string, Observation[]>>;

/** The claim key of an alert: one block per recipient and thread (or plan item). */
export function claimKey(alert: Observation): string {
  const recipient = filled(alert.owning_thread) ? alert.owning_thread : [alert.plan];
  if (alert.classification === "not open") return pyDumps(["not open", alert.plan, alert.item]);
  if (alert.classification === "waiting-external")
    return pyDumps([null, "waiting-external", alert.thread, alert.last_activity_at ?? null]);
  return pyDumps(
    filled(alert.thread) ? [recipient, alert.thread] : [recipient, alert.plan, alert.item],
  );
}

const isExternalWaitKey = (key: string): boolean => key.startsWith('[null, "waiting-external",');

function externalWaitThread(key: string): string | undefined {
  if (!isExternalWaitKey(key)) return undefined;
  const parsed = JSON.parse(key) as unknown;
  return Array.isArray(parsed) && typeof parsed[2] === "string" ? parsed[2] : undefined;
}

/** `_conversation_groups`: unclaimed alerts by owner, then by claim key. */
function groupAlerts(
  alerts: readonly Observation[],
  claimed: Readonly<Record<string, string>>,
  day: string,
): Groups {
  const groups: Groups = new Map();
  for (const alert of alerts) {
    const owner = alert.owning_thread;
    const key = claimKey(alert);
    const seen = own(claimed, key);
    if (isExternalWaitKey(key) ? seen !== undefined : seen === day) continue;
    const records = groups.get(owner) ?? new Map<string, Observation[]>();
    groups.set(owner, records);
    append(records, key, [alert]);
  }
  return groups;
}

/** `_claim_conversations`: claim at most CAP owners and CAP blocks each (all with `full`). */
function claim(input: EvaluatorInput, alerts: readonly Observation[]) {
  const claimed: Record<string, string> = { ...input.claimed };
  const eligible = alerts.filter(
    (alert) => !filled(input.mine) || alert.owning_thread === input.mine,
  );
  const groups = groupAlerts(eligible, claimed, input.day);
  const limit = input.full === true ? Infinity : CAP;
  const selected: SelectedBlock[] = [];
  let remaining = groups.size > limit;
  for (const [owner, records] of [...groups].slice(0, limit)) {
    const chosen = [...records].slice(0, limit);
    remaining ||= records.size > chosen.length;
    for (const [key, assignments] of chosen) {
      const thread = externalWaitThread(key);
      if (thread !== undefined) {
        for (const prev of Object.keys(claimed)) {
          if (prev !== key && externalWaitThread(prev) === thread) delete claimed[prev];
        }
      }
      claimed[key] = input.day;
      selected.push({ owner, key, assignments });
    }
  }
  const days = Object.fromEntries(
    Object.entries(claimed).filter(([key, day]) => isExternalWaitKey(key) || day >= input.day),
  );
  return { selected, days, remaining };
}

/** `_conversation_refresh`: name as many unobserved IDs as fit the remaining line budget. */
function refresh(
  unobserved: readonly string[],
  budget: number,
  partial: boolean,
  full: boolean,
): string {
  const labels = unobserved.map(shellQuote);
  const prefix = partial
    ? "refresh the snapshot to include "
    : "provide verified observations for ";
  const suffix = " and rerun tick";
  if (full) return prefix + labels.join(", ") + suffix;
  for (let count = Math.min(CAP, labels.length); count > 0; count--) {
    const extra = count < labels.length ? ` (${more(labels.length - count)})` : "";
    const message = prefix + labels.slice(0, count).join(", ") + extra + suffix;
    if (width(message) <= budget) return message;
  }
  const extra =
    labels.length > 1
      ? ` (${more(labels.length - 1)})`
      : " (rerun with --full for the complete ID)";
  const room = Math.max(1, budget - width(prefix + extra + suffix));
  return prefix + shown(labels[0] ?? "", room) + extra + suffix;
}

/** The #498 action for the plan owner's own finished thread. */
export function reconcileAction(alert: Observation): string {
  return `reconcile ${shown(alert.plan, 60)}/${alert.item} with its next milestone; no child result to collect`;
}

/** Advisory action when a lane waits only on external events with independent work available. */
export function waitingExternalAction(alert: Observation): string {
  return `check ready work in ${shown(alert.plan, 60)}/${alert.item}; thread ${shown(alert.thread ?? "", 40)} waits only on external events`;
}

export function blockDecisions(
  selected: readonly SelectedBlock[],
  mine: string | null | undefined,
): string[] {
  const decisions: string[] = [];
  const selfAssigned = selected.flatMap((block) =>
    block.assignments.filter((alert) => alert.classification === "self-assigned"),
  );
  const waitingExternal = selected.flatMap((block) =>
    block.assignments.filter((alert) => alert.classification === "waiting-external"),
  );
  const advisoryOnly = new Set(["self-assigned", "waiting-external"]);
  if (selected.some((block) => !advisoryOnly.has(block.assignments[0]?.classification ?? ""))) {
    decisions.push(filled(mine) ? "follow the listed recovery steps" : "route the listed blocks");
  }
  decisions.push(...selfAssigned.map(reconcileAction));
  decisions.push(...waitingExternal.map(waitingExternalAction));
  return decisions;
}

export function evaluate(input: EvaluatorInput): Evaluation {
  const now = parseInstant(input.now);
  if (now === undefined) throw new RangeError("pass now as an ISO timestamp");
  const threads = new Map(input.threads.map((row) => [row.id, row]));
  const prefixes = input.statePrefixes ?? parseStatePrefixes(undefined);
  const { observations, holds } = observe({ input, threads, prefixes, now });
  const alerts = observations.filter((row) => ALERTS.has(row.classification));
  const { selected, days, remaining } = claim(input, alerts);
  const mine = input.mine ?? null;
  const visible =
    mine === null ? observations : observations.filter((row) => row.owning_thread === mine);
  const decisions = [
    ...new Set(
      [...holds].filter(([owner]) => mine === null || owner === mine).flatMap(([, texts]) => texts),
    ),
    ...(filled(input.advice) ? [input.advice] : []),
    ...blockDecisions(selected, mine),
  ];
  if (remaining) decisions.push("rerun with --full to claim the remaining blocks and steps");
  const unobserved = [
    ...new Set(
      visible.flatMap((row) =>
        row.classification === "unobserved" && filled(row.thread) ? [row.thread] : [],
      ),
    ),
  ];
  const coverage = input.listing?.coverage;
  if (unobserved.length > 0) {
    const budget = PLAN_LINE_MAX - width("action: " + [...decisions, ""].join("; "));
    const partial = coverage === "partial" && unobserved.some((tid) => !threads.has(tid));
    decisions.push(refresh(unobserved, budget, partial, input.full === true));
  } else if (coverage === "partial") {
    decisions.push("refresh the snapshot with the remaining open listing pages and rerun tick");
  }
  return {
    observations: visible,
    alerts,
    selected,
    days,
    decisions,
    wake: selected.length > 0 || decisions.length > 0,
  };
}

export interface Supervision {
  evaluation: Evaluation;
  /**
   * The LLM tick must decide: a plan could not be parsed, or (with `llm` among the sources) the
   * snapshot misses observations.
   */
  llmFallback: boolean;
}

/** Consult the evaluator only when `preferences.tick.sources` includes `local`. */
export function supervise(input: EvaluatorInput, sources: TickSources): Supervision | undefined {
  if (!consultsLocal(sources)) return undefined;
  const evaluation = evaluate(input);
  const missing =
    input.listing?.coverage === "partial" ||
    evaluation.observations.some((row) => row.classification === "unobserved");
  const unparsed = (input.unparsed?.length ?? 0) > 0;
  return { evaluation, llmFallback: unparsed || (missing && sources.sources.includes("llm")) };
}
