// Streaming ledger reader and O((N + E) log E) quality-event join for `history --context`.

import { repoAliases, type Aliases } from "../commands/landing/identity.ts";
import { instant } from "../commands/ledger/gate-rows.ts";
import { Defer } from "../commands/review/report-text.ts";
import { strip as pyStrip, type YamlMap } from "../core/yaml.ts";
import { entriesOf } from "../host/ledger.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  canonRepo,
  ownerKey,
  planOwners,
  type Owners,
  type OwnerSource,
} from "./history-context-owners.ts";
import { deferNow } from "./types.ts";

export const SIGNAL_NAMES = ["rework", "stall", "missed notice"] as const;
const SIGNAL_KEYS = ["rework", "stall", "missed_notice"] as const;
const WINDOW_SECONDS = 30 * 60;
const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,200}\Z`);
const EVENT_TIME = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z`,
);
const STANDARD = new Set(["default", "standard", "auto"]);
const CACHE_WRITE = "cache_write_input_tokens";
export const COST_METRICS = [
  "total input",
  "uncached input",
  "cached input",
  "cache write",
  "output",
  "estimated USD",
] as const;
const EVENT_FIELDS: Record<string, readonly string[]> = {
  "review-round": ["result"],
  friction: ["category", "severity", "failure_class"],
  escalate: ["cause"],
  complete: ["outcome"],
  "stalled-tick": ["classification"],
  "board-nudge": ["reason"],
};
const DEFAULT_SIGNALS = (
  "review-round.result.findings=rework review-round.result.regression=rework " +
  "review-round.result.design-gap=rework escalate.cause.rework=rework " +
  "escalate.cause.findings=rework complete.outcome.rework=rework complete.outcome.stall=stall " +
  "friction.failure_class.context-cap=stall stalled-tick.classification.stalled=missed_notice " +
  "board-nudge.reason.lag=missed_notice board-nudge.reason.stale=missed_notice"
)
  .split(" ")
  .map((pair): [unknown, unknown] => {
    const [selector = "", signal = ""] = pair.split("=");
    return [selector, signal];
  });
const SIGNAL_VALUE = pythonRegex(String.raw`^[A-Za-z0-9_-]+\Z`);

type Rule = { fields: [field: string, value: string][]; bit: number };
type Selector = { configured: number; rules: Rule[] };
export type Selectors = { byEvent: Map<string, Selector>; enabled: number };

function selectorRule(selector: string, signal: unknown): [event: string, Rule] | undefined {
  const [event = "", ...parts] = selector.split(".");
  const at = SIGNAL_KEYS.findIndex((key) => key === signal);
  const allowed = Object.hasOwn(EVENT_FIELDS, event) ? EVENT_FIELDS[event] : undefined;
  if (at < 0 || allowed === undefined || parts.length === 0 || parts.length % 2 !== 0)
    return undefined;
  const fields: Rule["fields"] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const [field = "", value = ""] = parts.slice(i, i + 2);
    if (!allowed.includes(field) || !SIGNAL_VALUE.test(value)) return undefined;
    fields.push([field, value]);
  }
  return [event, { fields, bit: 1 << at }];
}

/** Python calls `split` on each key before it can judge the entries after it. */
function ruleOf(key: unknown, signal: unknown): [event: string, Rule] | undefined {
  if (typeof key !== "string") return deferNow("quality preferences need Python");
  return selectorRule(key, signal);
}

/** `history.quality_signals`; anything but a valid mapping reads as the default one. */
export function qualitySelectors(preferred: unknown): Selectors {
  const own: [unknown, unknown][] =
    preferred instanceof Map ? [...(preferred as Map<unknown, unknown>)] : [];
  const valid =
    preferred instanceof Map && own.every(([key, signal]) => ruleOf(key, signal) !== undefined);
  const selectors: Selectors = { byEvent: new Map(), enabled: 0 };
  const entries: [unknown, unknown][] = valid ? own : DEFAULT_SIGNALS;
  for (const [key, signal] of entries) {
    const found = ruleOf(key, signal);
    if (found === undefined) continue;
    const [event, rule] = found;
    const selector = selectors.byEvent.get(event) ?? { configured: 0, rules: [] };
    selector.configured |= rule.bit;
    selector.rules.push(rule);
    selectors.byEvent.set(event, selector);
    selectors.enabled |= rule.bit;
  }
  return selectors;
}

type Row = Record<string, unknown>;
const idOf = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const obj = (v: unknown): Row =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !Object.hasOwn(v, "\u0000float")
    ? (v as Row)
    : {};
export const metric = (v: unknown, min = 0): number | undefined => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min) return undefined;
  return v <= Number.MAX_SAFE_INTEGER ? v : deferNow("a counter needs Python integers");
};
const rate = (v: unknown): number | undefined => {
  const n =
    typeof v === "number"
      ? v
      : typeof v === "object" && v !== null && !Array.isArray(v) && Object.hasOwn(v, "\u0000float")
        ? (v as Record<string, unknown>)["\u0000float"]
        : undefined;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return undefined;
  return n <= Number.MAX_SAFE_INTEGER ? n : deferNow("a USD amount needs Python");
};
const costValue = (usage: Row, key: string): number | undefined => {
  const raw = obj(usage[key]).value;
  return key === "usd" ? rate(raw) : metric(raw);
};
const uncached = (usage: Row): number | undefined => {
  const total = metric(obj(usage.input_tokens).value);
  const cached = metric(obj(usage.cached_input_tokens).value);
  return total !== undefined && cached !== undefined && cached <= total
    ? total - cached
    : undefined;
};
export const seconds = (v: unknown): number | undefined => {
  const p = instant(v);
  return p?.offset === true ? p.micros / 1e6 : undefined;
};
const eventSeconds: typeof seconds = (v) => {
  if (typeof v === "string" && !EVENT_TIME.test(v))
    deferNow("ledger evidence timestamp needs Python");
  return seconds(v);
};
export const push = <K, V>(m: Map<K, V[]>, k: K, v: V): void => {
  const list = m.get(k);
  if (list === undefined) m.set(k, [v]);
  else list.push(v);
};
function firstAt<T>(list: readonly T[], lo: number, stampOf: (entry: T) => number): number {
  let [l, r] = [0, list.length];
  while (l < r) {
    const mid = (l + r) >>> 1;
    const entry = list[mid];
    if (entry !== undefined && stampOf(entry) < lo) l = mid + 1;
    else r = mid;
  }
  return l;
}
const numericStamp = (stamp: number): number => stamp;

export type UsageRow = {
  model: unknown;
  source: unknown;
  window: number | undefined;
  tokens: number | undefined;
  estimated: boolean;
  observedAt: number | undefined;
  ids: [thread: string | null, ref: string | null, repo: string | null];
  quality: (number | undefined)[];
  refresh: boolean;
  runKey: string | null;
  refreshFrom: string | null;
  costs: (number | undefined)[];
  tier: 0 | 1 | 2;
};
type QEvent = [number, string | null, string | null, string | null, number, number];
export type Evidence = {
  rows: UsageRow[];
  events: QEvent[];
  refRepos: Map<string, string | null>;
  aliases: Aliases;
};

function projectUsage(
  row: Row,
  ref: string | null,
  aliases: Aliases,
  stampOf: typeof seconds,
): UsageRow {
  const [usage, rawQ] = [obj(row.usage), obj(row.quality)];
  const ctx = obj(usage.context_input_tokens);
  const t = typeof row.service_tier === "string" ? pyStrip(row.service_tier).toLowerCase() : "";
  const fast =
    t !== "" &&
    !STANDARD.has(t) &&
    typeof row.tier_thread === "string" &&
    RUN_ID.test(row.tier_thread);
  return {
    model: row.model,
    source: row.source,
    window: metric(obj(usage.context_window).value),
    tokens: metric(ctx.value),
    estimated: ctx.provenance === "estimated",
    observedAt: stampOf(row.observed_at),
    ids: [idOf(row.thread_key), ref, canonRepo(idOf(row.repo), aliases)],
    quality: SIGNAL_KEYS.map((k) => metric(rawQ[k])),
    refresh: row.refresh === true,
    runKey: typeof row.run_key === "string" ? row.run_key : null,
    refreshFrom: typeof row.refresh_from === "string" ? row.refresh_from : null,
    costs: [
      costValue(usage, "input_tokens"),
      uncached(usage),
      costValue(usage, "cached_input_tokens"),
      costValue(usage, CACHE_WRITE),
      costValue(usage, "output_tokens"),
      costValue(usage, "usd"),
    ],
    tier: fast ? 2 : Object.hasOwn(row, "service_tier") ? 1 : 0,
  };
}

function qualityEvent(
  selectors: Selectors,
  event: string | null,
  row: Row,
  ref: string | null,
  aliases: Aliases,
  stampOf: typeof seconds,
): QEvent | undefined {
  const group = event === null ? undefined : selectors.byEvent.get(event);
  const stamp = group === undefined ? undefined : stampOf(row.ts);
  if (group === undefined || stamp === undefined) return undefined;
  let matches = 0;
  for (const { fields, bit } of group.rules)
    if (fields.every(([field, value]) => row[field] === value)) matches |= bit;
  const repo = canonRepo(idOf(row.repo), aliases);
  return [stamp, idOf(row.thread_key), repo, ref, group.configured, matches];
}

function appendUsage(rows: UsageRow[], usage: UsageRow, last: number | undefined, oldest: number) {
  if (last === undefined || rows.length < last) {
    rows.push(usage);
    return oldest;
  }
  rows[oldest] = usage;
  return (oldest + 1) % last;
}

function contextAliases(assets: YamlMap): Aliases {
  try {
    return repoAliases(assets);
  } catch (error) {
    if (error instanceof Defer) return deferNow(error.message);
    throw error;
  }
}

function trackItem(
  refRepos: Evidence["refRepos"],
  row: Row,
  aliases: ReturnType<typeof contextAliases>,
) {
  const label =
    typeof row.ref === "string" && pyStrip(row.ref) !== "" ? (cleanRef(row.ref) ?? "item") : null;
  const repo = label === null ? null : canonRepo(row.repo, aliases);
  if (label !== null && repo !== null) {
    const prev = refRepos.get(label);
    refRepos.set(label, prev === undefined || prev === repo ? repo : null);
  }
  return { label, ref: label ?? idOf(row.ref) };
}

export function readEvidence(
  folder: string,
  assets: YamlMap,
  wanted: string,
  last?: number,
  eventView = false,
  selectors = qualitySelectors(undefined),
): Evidence {
  const aliases = contextAliases(assets);
  const found: Evidence = { rows: [], events: [], refRepos: new Map(), aliases };
  const stampOf = eventView ? eventSeconds : seconds;
  let oldest = 0;
  for (const [, row] of entriesOf(folder, undefined, true)) {
    const { label, ref } = trackItem(found.refRepos, row, aliases);
    const event = idOf(row.event);
    if (event === "runtime-evidence") deferNow("runtime evidence needs Python");
    if (event === "usage") {
      if (row.role !== "orchestrator" || (wanted !== "" && label !== wanted)) continue;
      oldest = appendUsage(found.rows, projectUsage(row, ref, aliases, stampOf), last, oldest);
      continue;
    }
    const q = qualityEvent(selectors, event, row, ref, aliases, stampOf);
    if (q !== undefined) found.events.push(q);
  }
  if (oldest !== 0) found.rows = found.rows.slice(oldest).concat(found.rows.slice(0, oldest));
  return found;
}

/** The thread that owns each thread-less event's item. */
export const itemOwners = (source: OwnerSource, { events, aliases, refRepos }: Evidence): Owners =>
  planOwners(
    source,
    events.map((e) => ({ thread: e[1] !== null, item: e[2] !== null && e[3] !== null })),
    aliases,
    refRepos,
  );

export function requireModelled(checkTiers: () => void, { rows }: Evidence): void {
  if (rows.some((r) => r.tier === 2)) deferNow("a fast service tier needs Python");
  if (rows.some((r) => r.tier === 1)) checkTiers();
}

const scopeKey = (...parts: (string | null)[]): string => JSON.stringify(parts);

const threadScopes = (thread: string, ref: string | null): string[] => [
  scopeKey("thread", thread, ref),
  scopeKey("any-item", thread, null),
];

function itemScopes(repo: string, ref: string, owners: Owners): string[] {
  const owner = owners.get(ownerKey(repo, ref));
  const item = scopeKey("item", repo, ref);
  return owner === undefined ? [item] : [item, ...threadScopes(owner, ref)];
}
/** Per-row 6-bit mask: bits 0..2 = eligible, bits 3..5 = positive. */
export type Derived = {
  masks: number[];
  starts: (number | undefined)[];
  inRange: number;
  unlinked: number;
  eventLines: string[];
};

type Recorded = { stamp: number; id: number; positive: boolean };
const eventStamp = (event: Recorded): number => event.stamp;

function indexEvents(events: readonly QEvent[], now: number, owners: Owners) {
  const recorded = new Map<string, Recorded[]>();
  const positives = new Map<string, number[]>();
  for (const [id, [stamp, thread, repo, ref, configured, matches]] of events.entries()) {
    if (stamp > now) continue;
    const scopes =
      thread !== null
        ? threadScopes(thread, ref)
        : ref !== null && repo !== null
          ? itemScopes(repo, ref, owners)
          : [];
    for (const scope of scopes)
      for (let i = 0; i < 3; i++) {
        if ((configured & (1 << i)) === 0) continue;
        const key = `${scope}\0${i}`;
        const positive = (matches & (1 << i)) !== 0;
        push(recorded, key, { stamp, id, positive });
        if (positive) push(positives, key, stamp);
      }
  }
  for (const list of recorded.values()) list.sort((a, b) => a.stamp - b.stamp);
  for (const list of positives.values()) list.sort((a, b) => a - b);
  return { recorded, positives };
}

function rowScopes({ ids: [t, ref, own] }: UsageRow, refRepos: Evidence["refRepos"]): string[] {
  const repo = own ?? (ref !== null ? (refRepos.get(ref) ?? null) : null);
  const scopes =
    t === null
      ? []
      : ref === null
        ? [scopeKey("any-item", t, null)]
        : [scopeKey("thread", t, ref), scopeKey("thread", t, null)];
  if (ref !== null && repo !== null) scopes.push(scopeKey("item", repo, ref));
  return scopes;
}

type BucketIntervals = Map<string, number[]>[];

function eventLine(
  bucket: string,
  signals: BucketIntervals | undefined,
  recorded: ReadonlyMap<string, Recorded[]>,
  windowSeconds: number,
): string {
  const rates = SIGNAL_NAMES.map((name, i) => {
    const ranges = signals?.[i];
    if (ranges === undefined) return `${name} n/a`;
    const matched = new Map<number, boolean>();
    for (const scope of ranges.keys()) {
      const events = recorded.get(scope) ?? [];
      const starts = ranges.get(scope) ?? [];
      let stop = 0;
      // Each scope's events are visited once across overlapping windows in the bucket.
      for (const start of starts.sort((a, b) => a - b)) {
        stop = Math.max(stop, firstAt(events, start, eventStamp));
        for (
          let event = events[stop];
          event !== undefined && event.stamp <= start + windowSeconds;
          event = events[++stop]
        ) {
          matched.set(event.id, event.positive);
        }
      }
    }
    const positive = [...matched.values()].filter(Boolean).length;
    return `${name} ${matched.size === 0 ? "n/a" : `${positive}/${matched.size}`}`;
  });
  return `${bucket.slice(2)}: ${rates.join(", ")}`;
}

function matchWindow(
  scopes: readonly string[],
  start: number,
  { recorded, positives }: ReturnType<typeof indexEvents>,
  output: Derived,
  intervals: BucketIntervals | undefined,
  windowSeconds: number,
): number {
  let mask = 0;
  const end = start + windowSeconds;
  for (let i = 0; i < 3; i++)
    for (const scope of scopes) {
      const key = `${scope}\0${i}`;
      const ts = recorded.get(key);
      const since = ts?.[0]?.stamp;
      if (ts === undefined || since === undefined) continue;
      const hasEvent = (ts[firstAt(ts, start, eventStamp)]?.stamp ?? Infinity) <= end;
      if (hasEvent) output.inRange |= 1 << i;
      output.starts[i] = Math.min(output.starts[i] ?? since, since);
      if (start < since) continue;
      const ranges = intervals?.[i];
      if (hasEvent && ranges !== undefined) push(ranges, key, start);
      const hits = positives.get(key);
      const positive =
        hits !== undefined && (hits[firstAt(hits, start, numericStamp)] ?? Infinity) <= end;
      mask |= (1 << i) | (positive ? 8 << i : 0);
    }
  return mask;
}

export function derivedQuality(
  { rows, events, refRepos }: Evidence,
  now: number,
  eventBuckets?: readonly string[],
  windowSeconds = WINDOW_SECONDS,
  owners: Owners = new Map(),
): Derived {
  const index = indexEvents(events, now, owners);
  const output: Derived = {
    masks: [],
    starts: [undefined, undefined, undefined],
    inRange: 0,
    unlinked: 0,
    eventLines: [],
  };
  const intervals = new Map<string, BucketIntervals>();
  for (const [at, row] of rows.entries()) {
    const bucket = eventBuckets?.[at];
    let bucketIntervals = bucket === undefined ? undefined : intervals.get(bucket);
    if (bucket !== undefined && bucketIntervals === undefined) {
      bucketIntervals = SIGNAL_NAMES.map(() => new Map<string, number[]>());
      intervals.set(bucket, bucketIntervals);
    }
    const scopes = rowScopes(row, refRepos);
    if (scopes.length === 0) output.unlinked++;
    const start = row.observedAt;
    output.masks.push(
      start !== undefined && scopes.length > 0 && windowSeconds <= now - start
        ? matchWindow(scopes, start, index, output, bucketIntervals, windowSeconds)
        : 0,
    );
  }
  output.eventLines = [...intervals.keys()]
    .sort()
    .map((bucket) => eventLine(bucket, intervals.get(bucket), index.recorded, windowSeconds));
  return output;
}
