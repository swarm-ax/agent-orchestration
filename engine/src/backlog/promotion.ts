import type { YamlMap } from "../core/yaml.ts";
import { backlogPreferences, priorityConfig, type PriorityConfig, type Weights } from "./config.ts";
import { distinctOccurrences, rowTruthy } from "./distinct.ts";
import { ageDays, countOccurrence, Decay, label } from "./evidence-item.ts";
import { latestFilings, requireIntegerSpelling } from "./filing.ts";
import {
  BacklogIdentity,
  forgeRepo,
  issueRef,
  storedIssue,
  UnsupportedBacklog,
  type IssueKey,
} from "./identity.ts";
import { datedBacklog } from "./ledger-source.ts";
import { effectivePriority, weightedEvidence } from "./score.ts";

type Entry = Parameters<typeof datedBacklog>[0][number];
type Options = {
  now: number;
  repo: string;
  ref: string;
  severity: string;
  dispatch?: string;
  assets?: YamlMap;
  aliases?: ReadonlyMap<string, string>;
  priority?: YamlMap;
  policyRepo?: string | null;
  policyForge?: string | null;
};
type Promotion = {
  filed: string;
  effective: string;
  occurrences: number;
  recurrence: number;
  reach: string | null;
  score: number;
  weights: Weights;
  thresholds: PriorityConfig["thresholds"];
  half_life_days: number;
};
const priorities = ["", "P3", "P2", "P1", "P0"];

function reservationEvidence(
  events: readonly Entry[],
  ref: string,
  qualified: string | null,
  forge: string | null,
) {
  const filings = latestFilings(events, (entry) => entry.row);
  const lines = new Set<number>();
  const allowed = new Set<string>();
  if (qualified !== null) allowed.add(qualified);
  if (forge !== null) allowed.add(forge);
  const reservations = [...filings.values()].filter(
    ({ row }) => !rowTruthy(row.released) && ref === (rowTruthy(row.issue) ? row.issue : row.ref),
  );
  if (!reservations.some(({ row }) => priorities.indexOf(label(row.severity)) > 0)) return null;
  for (const { row, source } of reservations) {
    const identity = issueRef(storedIssue(row.issue), true);
    const repo = identity?.[0] ?? null;
    if (repo !== null) allowed.add(repo);
    if (!Array.isArray(row.rows)) continue;
    requireIntegerSpelling(source);
    const numbers: readonly unknown[] = row.rows;
    for (const n of numbers) if (typeof n === "number" && Number.isSafeInteger(n)) lines.add(n);
  }
  return { lines, allowed };
}

function matchesIssue(
  raw: unknown,
  target: IssueKey,
  repo: string | null,
  model: BacklogIdentity,
  allowed: ReadonlySet<string>,
): boolean {
  if (!rowTruthy(raw)) return true;
  const stored = storedIssue(raw);
  const linked = model.key(stored, repo, true);
  if (linked === null || linked[0] !== target[0] || linked[1] !== target[1]) return false;
  const qualified = issueRef(stored, true)?.[0] ?? null;
  return qualified === null || allowed.has(qualified);
}

function scopedPriority(
  model: BacklogIdentity,
  options: Options,
  qualified: string | null,
): YamlMap {
  const own = options.policyRepo ?? "";
  const foreignRepo =
    own !== "" && model.repositoryAlias(own) !== model.repositoryAlias(options.repo);
  const foreignForge = forgeRepo(qualified) !== null && qualified !== options.policyForge;
  return foreignRepo || foreignForge ? new Map() : (options.priority ?? new Map());
}

function promotionDecay(
  relevant: readonly Entry[],
  model: BacklogIdentity,
  target: IssueKey,
  allowed: ReadonlySet<string>,
  now: number,
  prefs: ReturnType<typeof backlogPreferences>,
): Decay {
  const rows = distinctOccurrences(datedBacklog(relevant, now), model, prefs.signalDedupHours);
  const decay = new Decay();
  const seen = new Set<string>();
  for (const [, row, stamp] of rows) {
    const repo = model.repository(row.repo);
    if (!matchesIssue(row.issue, target, repo, model, allowed)) continue;
    const context = model.context(row);
    if (repo !== model.target || context === null) continue;
    const key = JSON.stringify(context);
    if (seen.has(key)) continue;
    seen.add(key);
    countOccurrence(
      decay,
      stamp,
      ageDays(now, stamp),
      prefs.halfLifeDays,
      prefs.blockingWindowDays,
    );
  }
  return decay;
}

/** Evaluate reserved ledger evidence. Events are the caller's filing view of the same ledger. */
export function evaluatePromotion(
  entries: readonly Entry[],
  events: readonly Entry[],
  options: Options,
): Promotion | null {
  const { ref, severity, repo, now } = options;
  const priority = priorities.indexOf(severity);
  const raw = options.dispatch === undefined || options.dispatch === "" ? ref : options.dispatch;
  const parsed = issueRef(raw, true);
  if (priority <= 0 || parsed === null) return null;
  const model = new BacklogIdentity(repo, options.aliases ?? new Map(), []);
  const policy = scopedPriority(model, options, parsed[0]);
  const assets = options.assets ?? new Map();
  const config = priorityConfig(assets, policy);
  if (!config.enabled) return null;
  const target = model.key(raw, model.target, true);
  if (target === null) return null;
  const reservation = reservationEvidence(events, ref, parsed[0], model.forgeTarget);
  if (reservation === null) return null;
  const relevant = entries.filter(
    ({ line, row }) => reservation.lines.has(line) && row.event === "friction",
  );
  const prefs = backlogPreferences(assets);
  const decay = promotionDecay(relevant, model, target, reservation.allowed, now, prefs);
  if (decay.occurrences === 0) return null;
  const rawReach = policy.get("default_reach");
  const reach = rawReach === null || rawReach === "skill" ? rawReach : "repo";
  const reachScore = reach === "skill" ? config.skillReach : 1;
  const score = weightedEvidence(prefs.weights, decay.recurrence, 0, priority, reachScore) / 2;
  if (!Number.isFinite(score))
    throw new UnsupportedBacklog("promotion score outside supported range");
  const effective = effectivePriority(severity, config, score);
  if (effective >= severity) return null;
  return {
    filed: severity,
    effective,
    occurrences: decay.occurrences,
    recurrence: decay.recurrence,
    reach,
    score,
    weights: prefs.weights,
    thresholds: config.thresholds,
    half_life_days: prefs.halfLifeDays,
  };
}
