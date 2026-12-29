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
const EXTERNAL_WAIT_MINUTES = 15;
const SINGLE_ROW_EXTERNAL_WAIT_MINUTES = 20;
const DEFAULT_FORGE_HOST = "github.com";

const PR_ISSUE_URL = pythonRegex(
  String.raw`^[a-z][a-z0-9+.-]*://([^/\s?#]+)/([^/\s?#]+)/([^/\s?#]+?)/(pull|issues)/([0-9]+)\Z`,
  "i",
);
const MD_LINK_URL = pythonRegex(String.raw`\[[^\]]*\]\(([^)\s]+)\)`);
const QUALIFIED_REF = pythonRegex(String.raw`^([a-z0-9][a-z0-9-]*/[a-z0-9_.-]+)#([0-9]+)\Z`, "i");
const BARE_NUM_REF = pythonRegex(String.raw`^(pr|pull|issue)?\s*#?([0-9]+)\Z`, "i");
const REF_SPLIT = pythonRegex(String.raw`[\s,]+`);
const HASH_NUM = pythonRegex(String.raw`^#?[0-9]+\Z`);

type RefKind = "pull" | "issues" | undefined;
type ParsedRef =
  | { tag: "linked"; host: string; repo: string; kind: RefKind; num: string }
  | { tag: "label"; kind: RefKind; num: string }
  | { tag: "text"; value: string };

function normalizeKind(raw: string | undefined): RefKind {
  if (raw === undefined) return undefined;
  const lower = raw.toLowerCase();
  if (lower === "pr" || lower === "pull") return "pull";
  if (lower === "issue" || lower === "issues") return "issues";
  return undefined;
}

function stripUrlTail(value: string): string {
  const end = [value.indexOf("?"), value.indexOf("#")].reduce(
    (min, at) => (at !== -1 && at < min ? at : min),
    value.length,
  );
  let clean = value.slice(0, end).trim();
  while (clean.endsWith("/")) clean = clean.slice(0, -1);
  return clean;
}

function stripGitSuffix(name: string): string {
  return name.toLowerCase().endsWith(".git") ? name.slice(0, -4) : name;
}

function unwrapBackticks(value: string): string {
  let token = value.trim();
  while (token.startsWith("`") && token.endsWith("`") && token.length >= 2)
    token = token.slice(1, -1).trim();
  return token;
}

function parseRef(raw: string): ParsedRef {
  let token = unwrapBackticks(raw);
  const md = MD_LINK_URL.exec(token);
  if (md !== null && md[1] !== undefined) token = md[1];
  const url = PR_ISSUE_URL.exec(stripUrlTail(token));
  if (url !== null) {
    const repo = `${url[2] ?? ""}/${stripGitSuffix(url[3] ?? "")}`.toLowerCase();
    return {
      tag: "linked",
      host: (url[1] ?? "").toLowerCase(),
      repo,
      kind: normalizeKind(url[4]),
      num: url[5] ?? "",
    };
  }
  const qual = QUALIFIED_REF.exec(token);
  if (qual !== null) {
    return {
      tag: "linked",
      host: DEFAULT_FORGE_HOST,
      repo: (qual[1] ?? "").toLowerCase(),
      kind: undefined,
      num: qual[2] ?? "",
    };
  }
  const bare = BARE_NUM_REF.exec(token);
  if (bare !== null && bare[2] !== undefined && (bare[1] !== undefined || token.startsWith("#"))) {
    return { tag: "label", kind: normalizeKind(bare[1]), num: bare[2] };
  }
  return { tag: "text", value: token };
}

function kindsMatch(a: RefKind, b: RefKind): boolean {
  return a === undefined || b === undefined || a === b;
}

function refsMatch(followup: ParsedRef, candidate: ParsedRef, planRepo?: string | null): boolean {
  if (followup.tag === "linked" && candidate.tag === "linked") {
    return (
      followup.host === candidate.host &&
      followup.repo === candidate.repo &&
      followup.num === candidate.num &&
      kindsMatch(followup.kind, candidate.kind)
    );
  }
  if (followup.tag === "label" && (candidate.tag === "linked" || candidate.tag === "label")) {
    return followup.num === candidate.num && kindsMatch(followup.kind, candidate.kind);
  }
  if (followup.tag === "linked" && candidate.tag === "label" && filled(planRepo)) {
    return (
      followup.host === DEFAULT_FORGE_HOST &&
      followup.repo === stripGitSuffix(stripUrlTail(planRepo)).toLowerCase() &&
      followup.num === candidate.num &&
      kindsMatch(followup.kind, candidate.kind)
    );
  }
  return followup.tag === "text" && candidate.tag === "text" && followup.value === candidate.value;
}

function hasResumeFollowup(
  refs: ReadonlySet<string> | undefined,
  candidates: readonly (string | undefined)[],
  planRepo?: string | null,
): boolean {
  if (refs === undefined || refs.size === 0) return false;
  const parsedRefs = [...refs].map(parseRef).filter((r) => r.tag !== "text" || r.value !== "");
  for (const raw of candidates) {
    if (raw === undefined || raw === "") continue;
    const parts = raw.split(REF_SPLIT);
    const tokens: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? "";
      const next = parts[i + 1];
      if (normalizeKind(part) !== undefined && next !== undefined && HASH_NUM.test(next)) {
        tokens.push(`${part} ${next}`);
        i++;
      } else {
        tokens.push(part);
      }
    }
    let rest = raw;
    for (let match = MD_LINK_URL.exec(rest); match !== null; match = MD_LINK_URL.exec(rest)) {
      if (match[1] !== undefined) tokens.push(match[1]);
      rest = rest.slice(match.index + Math.max(1, match[0].length));
    }
    for (const part of tokens) {
      const candidate = parseRef(part);
      if (candidate.tag === "text" && candidate.value === "") continue;
      if (parsedRefs.some((ref) => refsMatch(ref, candidate, planRepo))) return true;
    }
  }
  return false;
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
  seen: Set<string>,
  owned: Set<string>,
): Observation[] {
  const observations: Observation[] = [];
  const resumeRefs = context.input.resumeRefs;
  for (const plan of plans) {
    if (!filled(plan.owner)) continue;
    owned.add(plan.owner);
    if (plan.planHeld === true || seen.has(plan.owner)) continue;
    if (hasResumeFollowup(resumeRefs, [plan.owner, plan.slug])) continue;
    const row = context.threads.get(plan.owner);
    if (row === undefined || !isWaitingExternal(row, context.now, EXTERNAL_WAIT_MINUTES)) continue;
    const byId = new Map(plan.items.map((item) => [item.id, item]));
    const firstReady = readyItemIds(plan, context.prefixes).find(
      (id) =>
        !hasResumeFollowup(
          resumeRefs,
          [id, `${plan.slug}/${id}`, byId.get(id)?.prIssue],
          plan.repo,
        ),
    );
    if (firstReady === undefined) continue;
    seen.add(plan.owner);
    observations.push({
      plan: plan.slug,
      item: firstReady,
      thread: plan.owner,
      owning_thread: plan.owner,
      classification: "waiting-external",
      last_activity_at: row.last_activity_at,
      stall_minutes: EXTERNAL_WAIT_MINUTES,
    });
  }
  return observations;
}

function linkedExternalWaits(
  context: Context,
  plans: readonly PlanInput[],
  seen: Set<string>,
  owned: ReadonlySet<string>,
): Observation[] {
  const linked = new Map<string, { plan: PlanInput; item: PlanItemInput }[]>();
  for (const plan of plans) {
    if (plan.planHeld === true) continue;
    for (const item of activeItems(plan, context.prefixes)) {
      if (item.held === true) continue;
      for (const tid of new Set(item.threads)) {
        if (!owned.has(tid)) append(linked, tid, [{ plan, item }]);
      }
    }
  }
  const observations: Observation[] = [];
  const resumeRefs = context.input.resumeRefs;
  for (const [tid, rows] of Array.from(linked)) {
    const first = rows.find((r) => filled(r.plan.owner));
    if (seen.has(tid) || first === undefined) continue;
    const resumed = rows.some((r) =>
      hasResumeFollowup(
        resumeRefs,
        [tid, r.plan.slug, r.item.id, `${r.plan.slug}/${r.item.id}`, r.item.prIssue],
        r.plan.repo,
      ),
    );
    if (resumed) continue;
    const threshold = rows.length === 1 ? SINGLE_ROW_EXTERNAL_WAIT_MINUTES : EXTERNAL_WAIT_MINUTES;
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

function waitingExternalObservations(context: Context, plans: readonly PlanInput[]): Observation[] {
  if (context.input.hasAvailableProvider !== true) return [];
  const seen = new Set<string>();
  const owned = new Set<string>(context.input.fleetOwnedThreads);
  return [
    ...ownPlanExternalWaits(context, plans, seen, owned),
    ...linkedExternalWaits(context, plans, seen, owned),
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
  observations.push(...waitingExternalObservations(context, plans));
  return { observations, holds };
}

export type { Context };
