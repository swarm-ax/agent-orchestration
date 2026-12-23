// What `history --context` reads from the ledger, and its derived quality (`quality_events`,
// `_quality_index` and `_derived_quality` in orch_usage_reports.py). Times are float seconds.
import { join } from "node:path";

import { plansEntries } from "../commands/board/sandbox.ts";
import { instant } from "../commands/ledger/gate-rows.ts";
import { rowsOf, type Row } from "../commands/ledger/history-rows.ts";
import { readIfPresent } from "../commands/ops/files.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { strip as pyStrip } from "../core/yaml.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { deferNow } from "./types.ts";

export const QUALITY = {
  rework: "rework",
  stall: "stall",
  missed_notice: "missed notice",
} as const;
export type Signal = keyof typeof QUALITY;
export const SIGNALS = Object.keys(QUALITY) as Signal[];
const WINDOW_SECONDS = 30 * 60;
const STANDARD_TIERS = ["default", "standard", "auto"];

/** The default `history.quality_signals` as `event field value signal`; a mapping is Python's. */
const SELECTORS = [
  "review-round result findings rework",
  "review-round result regression rework",
  "review-round result design-gap rework",
  "escalate cause rework rework",
  "escalate cause findings rework",
  "complete outcome rework rework",
  "complete outcome stall stall",
  "friction failure_class context-cap stall",
  "stalled-tick classification stalled missed_notice",
  "board-nudge reason lag missed_notice",
  "board-nudge reason stale missed_notice",
].map((line) => line.split(" ") as [string, string, string, Signal]);

const identity = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/** `datetime.fromisoformat` of an aware stamp, as `timestamp()` seconds. */
function seconds(value: unknown): number | undefined {
  const parsed = instant(value);
  return parsed?.offset === true ? parsed.micros / 1e6 : undefined;
}

/** A repository that names one: without aliases, anything but "" and "unknown". */
const canonicalRepo = (value: unknown): string | null => {
  const repo = identity(value);
  return repo === "unknown" ? null : repo;
};

type Event = {
  stamp: number;
  thread: string | null;
  repo: string | null;
  ref: string | null;
  configured: Set<Signal>;
  matches: Set<Signal>;
};

function qualityEvent(row: Row): Event[] {
  const selectors = SELECTORS.filter(([event]) => event === row.event);
  if (selectors.length === 0) return [];
  const stamp = seconds(row.ts);
  if (stamp === undefined) return [];
  const matching = selectors.filter(([, field, value]) => row[field] === value);
  return [
    {
      stamp,
      thread: identity(row.thread_key),
      repo: canonicalRepo(row.repo),
      ref: identity(row.ref),
      configured: new Set(selectors.map((selector) => selector[3])),
      matches: new Set(matching.map((selector) => selector[3])),
    },
  ];
}

export type Evidence = {
  /** The orchestrator usage rows asked for, oldest first. */
  rows: Row[];
  events: Event[];
  refRepos: Map<string, Set<string>>;
};

export function readEvidence(folder: string, wanted: string): Evidence {
  const found: Evidence = { rows: [], events: [], refRepos: new Map() };
  for (let row of rowsOf(folder)) {
    const raw = row.ref;
    const label =
      typeof raw === "string" && pyStrip(raw) !== "" ? (cleanRef(raw) ?? "item") : undefined;
    if (label !== undefined) {
      row = { ...row, ref: label };
      const repo = canonicalRepo(row.repo);
      if (repo !== null)
        found.refRepos.set(label, (found.refRepos.get(label) ?? new Set()).add(repo));
    }
    if (row.event === "runtime-evidence") deferNow("runtime evidence needs Python");
    if (row.event !== "usage") found.events.push(...qualityEvent(row));
    else if (row.role === "orchestrator" && (wanted === "" || label === wanted))
      found.rows.push(row);
  }
  return found;
}

/**
 * Python lists the plans for any event and reads an owner from them for a thread-less one, and it
 * weighs fast tiers against grants; the standard tiers ask for nothing.
 */
export function requireModelled(folder: string, { rows, events }: Evidence): void {
  if (events.length > 0) {
    const plans = plansEntries(join(folder, "plans"));
    const orphan = events.some((e) => e.thread === null && e.ref !== null && e.repo !== null);
    if (plans !== undefined && orphan) deferNow("plan owners need Python");
  }
  if (rows.some((row) => row.refresh === true)) deferNow("refresh comparisons need Python");
  const tiers = rows.flatMap((row) => (row.service_tier === undefined ? [] : [row.service_tier]));
  if (tiers.length === 0) return;
  if (!tiers.every((tier) => typeof tier === "string" && STANDARD_TIERS.includes(tier)))
    deferNow("fast tiers need Python");
  const local = join(folder, "catalog.local.yaml");
  if (!isAbsent(local) && readIfPresent(local, 1 << 20)?.includes("quirks") !== false)
    deferNow("local quirks need Python");
}

const scopeKey = (...parts: (string | null)[]): string => JSON.stringify(parts);
type Recorded = Map<string, [stamp: number, positive: boolean][]>;

/** Every configured event under each scope it covers, oldest first. */
function indexOf(events: readonly Event[], now: number): Recorded {
  const recorded: Recorded = new Map();
  for (const { stamp, thread, repo, ref, configured, matches } of events) {
    if (stamp > now) continue;
    let scopes: string[];
    if (thread !== null)
      scopes = [scopeKey("thread", thread, ref), scopeKey("any-item", thread, null)];
    else if (ref !== null && repo !== null) scopes = [scopeKey("item", repo, ref)];
    else continue;
    for (const scope of scopes)
      for (const signal of configured) {
        const stamps = recorded.get(scope + signal) ?? [];
        recorded.set(scope + signal, stamps);
        stamps.push([stamp, matches.has(signal)]);
      }
  }
  for (const stamps of recorded.values()) stamps.sort((a, b) => a[0] - b[0]);
  return recorded;
}

export type Derived = {
  signals: Map<Signal, boolean>[];
  starts: Map<Signal, number>;
  inRange: Set<Signal>;
  unlinked: number;
};

/** The scopes a turn can be joined on. */
function scopesOf(row: Row, refRepos: Evidence["refRepos"]): string[] {
  const thread = identity(row.thread_key);
  const ref = identity(row.ref);
  let repo = canonicalRepo(row.repo);
  const scopes: string[] = [];
  if (thread !== null && ref !== null)
    scopes.push(scopeKey("thread", thread, ref), scopeKey("thread", thread, null));
  else if (thread !== null) scopes.push(scopeKey("any-item", thread, null));
  if (ref !== null && repo === null) {
    const candidates = refRepos.get(ref);
    if (candidates?.size === 1) for (const only of candidates) repo = only;
  }
  if (ref !== null && repo !== null) scopes.push(scopeKey("item", repo, ref));
  return scopes;
}

export function derivedQuality({ rows, events, refRepos }: Evidence, now: number): Derived {
  const recorded = indexOf(events, now);
  const found: Derived = { signals: [], starts: new Map(), inRange: new Set(), unlinked: 0 };
  for (const row of rows) {
    const start = seconds(row.observed_at);
    const scopes = scopesOf(row, refRepos);
    const signals = new Map<Signal, boolean>();
    found.signals.push(signals);
    if (scopes.length === 0) found.unlinked++;
    if (start === undefined || WINDOW_SECONDS > now - start) continue;
    const end = start + WINDOW_SECONDS;
    for (const signal of SIGNALS)
      for (const scope of scopes) {
        const stamps = recorded.get(scope + signal);
        const since = stamps?.[0]?.[0];
        if (stamps === undefined || since === undefined) continue;
        const within = stamps.filter(([stamp]) => stamp >= start && stamp <= end);
        if (within.length > 0) found.inRange.add(signal);
        found.starts.set(signal, Math.min(found.starts.get(signal) ?? since, since));
        if (start < since) continue;
        const positive = within.some(([, hit]) => hit);
        signals.set(signal, signals.get(signal) === true || positive);
      }
  }
  return found;
}
