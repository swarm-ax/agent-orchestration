// Test-only fleet fixtures (#615 S3d): seeded plans across N repositories, a snapshot timeline and
// a clock schedule, rendered as Markdown plans the way coordinators write them. The timeline holds
// a quiet stretch, a single crossing, a thread in two plans of one owner, a plan without an owner,
// a #498 self-assignment, quota, stalls, recovery and a day boundary. Worst-case strings use
// 200-character thread IDs and 60-character slugs. The same (repos, seed) always gives the same case.
import type { ConversationRow, PlanInput } from "../model.ts";

interface FleetTick {
  now: string;
  threads: ConversationRow[];
}

export interface FleetCase {
  repos: number;
  plans: PlanInput[];
  /** The slug of the #498 plan: its owner's own finished thread, excluded from parity. */
  selfAssigned: string | null;
  ticks: FleetTick[];
  stall: { minutes: number };
}

/** mulberry32: a small seeded PRNG, so fixtures never depend on Math.random. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (value: number) => String(value).padStart(3, "0");
const SHARED = "shared-thread-1";

function slugOf(index: number): string {
  return index % 25 === 4 ? `p${pad(index)}-${"s".repeat(55)}` : `p${pad(index)}`;
}

function threadOf(index: number, item: number): string {
  const id = `w-${pad(index)}-${item}`;
  return index % 25 === 7 && item === 1 ? id + "-" + "t".repeat(200 - id.length - 1) : id;
}

function plans(repos: number): PlanInput[] {
  return Array.from({ length: repos }, (_, index) => {
    const owner = index === 0 && repos >= 3 ? null : `own-${index % 14}`;
    const threads = [threadOf(index, 1), threadOf(index, 2)];
    // Plans 1 and 15 share an owner (index % 14) and a thread: one claim key (design row 9).
    if (index === 1 || index === 15) threads[1] = SHARED;
    // Plan 2 (#498) holds only its owner's own item, so parity can leave the plan out whole.
    if (index === 2 && owner !== null) threads.splice(0, 2, owner);
    const items = threads.map((thread, item) => ({
      id: `I${item + 1}`,
      state: "in progress",
      needs: false,
      threads: [thread],
    }));
    return { slug: slugOf(index), owner, holds: [], items, repo: `org${index}/repo-${index}` };
  });
}

type Outcome = ConversationRow["last_run_outcome"];

function row(id: string, status: ConversationRow["status"], outcome: Outcome, at: string) {
  const base: ConversationRow = { id, status, last_run_outcome: outcome, last_activity_at: at };
  return outcome === "quota" ? { ...base, reset_at: "2026-12-22T03:00:00Z" } : base;
}

/** Every thread's row at each tick of the schedule; a few threads are never observed. */
function timeline(cases: PlanInput[], seed: number): FleetTick[] {
  const next = random(seed);
  const ids = [...new Set(cases.flatMap((plan) => plan.items.flatMap((item) => item.threads)))];
  const fate = new Map(ids.map((id) => [id, next()]));
  const schedule = [
    "2026-12-21T10:00:00Z",
    "2026-12-21T10:05:00Z",
    "2026-12-21T10:10:00Z",
    "2026-12-21T10:15:00Z",
    "2026-12-21T23:59:00Z",
    "2026-12-22T00:00:30Z",
    "2026-12-22T00:05:00Z",
  ];
  return schedule.map((now, step) => ({
    now,
    threads: ids.flatMap((id): ConversationRow[] => {
      const roll = fate.get(id) ?? 0;
      if (roll > 0.95) return [];
      if (id.startsWith("own-")) return [row(id, "idle", "completed", "2026-12-21T09:30:00Z")];
      if (id === SHARED && step >= 1) return [row(id, "idle", "completed", "2026-12-21T10:04:00Z")];
      if (step === 0 || roll > 0.6) return [row(id, "running", "unknown", now)];
      if (roll < 0.3)
        return [row(id, "idle", step === 3 ? "quota" : "failed", "2026-12-21T10:04:00Z")];
      return [row(id, "idle", "unknown", step >= 4 ? "2026-12-21T22:00:00Z" : now)];
    }),
  }));
}

export function fleetCase(repos: number, seed = 615): FleetCase {
  const all = plans(repos);
  const selfAssigned = repos >= 3 ? (all[2]?.slug ?? null) : null;
  return {
    repos,
    plans: all,
    selfAssigned,
    ticks: timeline(all, seed + repos),
    stall: { minutes: 60 },
  };
}

/** A plan as Markdown, with its owner and repository in Current state. */
export function planMarkdown(plan: PlanInput): string {
  const rows = plan.items.map(
    (item) => `| ${item.id} | ${item.id} | ${item.state} | no | ${item.threads.join(", ")} | |`,
  );
  return [
    `# ${plan.slug}`,
    "",
    "## Current state",
    "",
    ...(plan.owner === null ? [] : [`- Owner thread: ${plan.owner}`]),
    ...(plan.repo === null || plan.repo === undefined ? [] : [`- Repo: ${plan.repo}`]),
    "",
    "### Items",
    "| ID | Item | State | Needs owner | Threads | Thread harnesses |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

const REFRESH = ["provide verified observations for ", "refresh the snapshot to include "];

/**
 * An `action:` line as comparable sets: its literal parts, and the thread IDs its refresh part
 * names (per-plan and all-plans ticks word the refresh part differently for the same IDs).
 */
export function actionParts(action: string): { parts: string[]; refresh: string[] } {
  const parts: string[] = [];
  const refresh: string[] = [];
  for (const part of action === "none" ? [] : action.split("; ")) {
    const prefix = REFRESH.find((start) => part.startsWith(start));
    if (prefix === undefined) parts.push(part);
    else refresh.push(...part.slice(prefix.length, -" and rerun tick".length).split(", "));
  }
  return { parts: [...new Set(parts)].sort(), refresh: [...new Set(refresh)].sort() };
}

/** One tick of the per-plan projection: what `orch.py tick --full` on each plan alone gives. */
export interface PerPlanTick {
  now: string;
  days: [string, string][];
  alerts: string[];
  parts: string[];
  refresh: string[];
  /** The classifications Python gives the #498 plan's alerts (it has no self-assigned kind). */
  selfAssigned: string[];
}

/** One all-plans tick with Python's default caps, the #498 plan left out. */
export interface AggregateTick {
  now: string;
  summary: string;
  blocks: string[];
  action: string;
  days: Record<string, string>;
  alerts: unknown[];
}

export interface FleetRecording {
  repos: number;
  seed: number;
  perPlan: PerPlanTick[] | null;
  aggregate: AggregateTick[];
}

/** Repository counts the parity replay covers; per-plan runs stop at 30 to bound Python spawns. */
export const FLEET_SIZES = [0, 1, 3, 30, 100] as const;
export const PER_PLAN_MAX = 30;

export const sortedDays = (days: Record<string, string>): [string, string][] =>
  Object.entries(days).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
