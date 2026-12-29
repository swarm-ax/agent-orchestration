// Inputs and outputs of the all-plans conversation tick evaluator. Field names follow the
// Python records in skills/agent-orchestration/scripts/orch_snapshot.py so recorded state
// (`.conversations.tick.json`) and replays compare without translation.
import type { StatePrefixes } from "../plan-catalog/states.ts";

/** Python `_CONVERSATION_ALERTS`, plus `self-assigned` (#498) and `waiting-external`. */
const ALERT_KINDS = [
  "stalled",
  "failed",
  "interrupted",
  "cancelled",
  "quota",
  "finished-unreported",
  "self-assigned",
  "no-thread",
  "not open",
  "waiting-external",
] as const;

export type Classification = (typeof ALERT_KINDS)[number] | "healthy" | "slow" | "unobserved";

const alertSet = new Set<Classification>();
for (const kind of ALERT_KINDS) alertSet.add(kind);
export const ALERTS: ReadonlySet<Classification> = alertSet;

/** A conversation snapshot row that already passed `_conversation_snapshot` validation. */
export interface ConversationRow {
  id: string;
  status: "queued" | "running" | "waiting" | "idle" | "unknown";
  last_run_outcome: "unknown" | "completed" | "failed" | "interrupted" | "cancelled" | "quota";
  last_activity_at: string | null;
  wait_kind?: string | null;
  pending_background_work?: boolean;
  /** Optional harness distinction for `status === "waiting"` (omitted when unknown). */
  waiting_on?: "work" | "external";
  work_type?: string;
  harness?: string;
  reset_at?: string | null;
}

export interface PlanItemInput {
  id: string;
  /** The Items table State text; its kind comes from the board state prefixes. */
  state: string;
  /** The Needs owner column; only `false` items are supervised. */
  needs: boolean;
  threads: readonly string[];
  thread_harnesses?: Readonly<Record<string, string>>;
  /** A pause record holds this item. */
  held?: boolean;
  /** Prerequisite item IDs from the `After` column (empty entries kept to match `orch_plans.py`). */
  after?: readonly string[];
  /** Optional PR/issue cell used to match pending `resume` followups. */
  prIssue?: string;
}

export interface PlanInput {
  slug: string;
  /** The plan's `Owner thread:` value, or null. */
  owner: string | null;
  /** Texts of the plan's pause holds (`plan_holds`). */
  holds?: readonly string[];
  /** True when a structured plan-level pause holds this plan (present on every indexed plan). */
  planHeld?: boolean;
  /** Item IDs with unsettled dispatch receipts in `<plan>.dispatch.json`. */
  reserved?: readonly string[];
  /** True when `<plan>.dispatch.json` exists but is unreadable, corrupt, or non-object. */
  dispatchUnreadable?: boolean;
  items: readonly PlanItemInput[];
  /** The Current state `Repo:` as owner/name, or null: digest grouping only, never a decision. */
  repo?: string | null;
}

export interface StallLimits {
  /** `tick.stall_minutes` (default 60). */
  minutes: number;
  /** `tick.stall_minutes_by_work_type`. */
  byWorkType?: Readonly<Record<string, number>>;
}

export interface EvaluatorInput {
  now: string;
  /** The claim day (YYYY-MM-DD) of `now` in `board.nudge_timezone`. */
  day: string;
  plans: readonly PlanInput[];
  threads: readonly ConversationRow[];
  listing?: { coverage?: string; harness?: string };
  /** `days` from the previous `.conversations.tick.json`. */
  claimed?: Readonly<Record<string, string>>;
  /** `tick --mine <owner>`. */
  mine?: string | null;
  /** The child-health action of `tick --mine`, decided after the pause holds. */
  advice?: string | null;
  /** `tick --full`: no cap on owners and blocks. */
  full?: boolean;
  stall: StallLimits;
  /** Folded state prefixes; the defaults are Python's. */
  statePrefixes?: StatePrefixes;
  /** Slugs of plans the reader could not parse; any makes the tick defer to the LLM. */
  unparsed?: readonly string[];
  /** False when every configured provider in `assets.yaml` is exhausted. */
  hasAvailableProvider?: boolean;
  /** Pending `followups[].ref` values where `kind === "resume"` in `assets.yaml`. */
  resumeRefs?: ReadonlySet<string>;
  /** Threads that own a plan anywhere in the current fleet run. */
  fleetOwnedThreads?: ReadonlySet<string>;
}

export interface Observation {
  plan: string;
  item: string;
  thread: string | null;
  owning_thread: string | null;
  classification: Classification;
  harness?: string;
  last_activity_at?: string | null;
  reset_at?: string;
  stall_minutes?: number;
}

/** One claimed block: the first assignment of a claim key. */
export interface SelectedBlock {
  owner: string | null;
  key: string;
  assignments: readonly Observation[];
}

export interface Evaluation {
  observations: Observation[];
  alerts: Observation[];
  selected: SelectedBlock[];
  /** The next claim state (`days`). */
  days: Record<string, string>;
  /** The parts of the `action:` line, in order. */
  decisions: string[];
  /** True when the tick needs its coordinator: a claimed block or any decision. */
  wake: boolean;
}
