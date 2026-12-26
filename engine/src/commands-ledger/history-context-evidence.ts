// Streaming ledger reader and O((N + E) log E) quality-event join for `history --context`.
import { join } from "node:path";

import { plansEntries } from "../commands/board/sandbox.ts";
import { aliasRepo, repoAliases, type Aliases } from "../commands/landing/identity.ts";
import { instant } from "../commands/ledger/gate-rows.ts";
import { Defer } from "../commands/review/report-text.ts";
import { strip as pyStrip, type YamlMap } from "../core/yaml.ts";
import { entriesOf } from "../host/ledger.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { deferNow } from "./types.ts";

export const SIGNAL_NAMES = ["rework", "stall", "missed notice"] as const;
const SIGNAL_KEYS = ["rework", "stall", "missed_notice"] as const;
const WINDOW_SECONDS = 30 * 60;
const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,200}\Z`);
const STANDARD = new Set(["default", "standard", "auto"]);
const SELECTORS: Record<string, [number, string]> = {
  "review-round": [1, "result:findings:1 result:regression:1 result:design-gap:1"],
  escalate: [1, "cause:rework:1 cause:findings:1"],
  complete: [3, "outcome:rework:1 outcome:stall:2"],
  friction: [2, "failure_class:context-cap:2"],
  "stalled-tick": [4, "classification:stalled:4"],
  "board-nudge": [4, "reason:lag:4 reason:stale:4"],
};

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
export const seconds = (v: unknown): number | undefined => {
  const p = instant(v);
  return p?.offset === true ? p.micros / 1e6 : undefined;
};
const canonRepo = (v: unknown, aliases: Aliases): string | null => {
  const c = aliasRepo(v, aliases);
  return c !== null && c !== "" && c !== "unknown" ? c : null;
};
export const push = <K, V>(m: Map<K, V[]>, k: K, v: V): void => {
  const list = m.get(k);
  if (list === undefined) m.set(k, [v]);
  else list.push(v);
};
function hasInRange(list: readonly number[] | undefined, lo: number, hi: number): boolean {
  if (list === undefined) return false;
  let [l, r] = [0, list.length];
  while (l < r) {
    const mid = (l + r) >>> 1;
    if ((list[mid] ?? 0) < lo) l = mid + 1;
    else r = mid;
  }
  return l < list.length && (list[l] ?? Infinity) <= hi;
}

export type UsageRow = {
  model: unknown;
  window: number | undefined;
  tokens: number | undefined;
  estimated: boolean;
  observedAt: number | undefined;
  ids: [thread: string | null, ref: string | null, repo: string | null];
  quality: (number | undefined)[];
  refresh: boolean;
  tier: 0 | 1 | 2;
};
type QEvent = [number, string | null, string | null, string | null, number, number];
export type Evidence = { rows: UsageRow[]; events: QEvent[]; refRepos: Map<string, string | null> };

function projectUsage(row: Row, ref: string | null, aliases: Aliases): UsageRow {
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
    window: metric(obj(usage.context_window).value),
    tokens: metric(ctx.value),
    estimated: ctx.provenance === "estimated",
    observedAt: seconds(row.observed_at),
    ids: [idOf(row.thread_key), ref, canonRepo(idOf(row.repo), aliases)],
    quality: SIGNAL_KEYS.map((k) => metric(rawQ[k])),
    refresh: row.refresh === true,
    tier: fast ? 2 : Object.hasOwn(row, "service_tier") ? 1 : 0,
  };
}

function qualityEvent(
  event: string | null,
  row: Row,
  ref: string | null,
  aliases: Aliases,
): QEvent | undefined {
  const group = event !== null && Object.hasOwn(SELECTORS, event) ? SELECTORS[event] : undefined;
  const stamp = group === undefined ? undefined : seconds(row.ts);
  if (group === undefined || stamp === undefined) return undefined;
  let matches = 0;
  for (const rule of group[1].split(" ")) {
    const [field = "", value = "", bit = "0"] = rule.split(":");
    if (row[field] === value) matches |= Number(bit);
  }
  return [stamp, idOf(row.thread_key), canonRepo(idOf(row.repo), aliases), ref, group[0], matches];
}

function appendUsage(rows: UsageRow[], usage: UsageRow, last: number | undefined, oldest: number) {
  if (last === undefined || rows.length < last) {
    rows.push(usage);
    return oldest;
  }
  rows[oldest] = usage;
  return (oldest + 1) % last;
}

export function readEvidence(
  folder: string,
  assets: YamlMap,
  wanted: string,
  last?: number,
): Evidence {
  let aliases: Aliases;
  try {
    aliases = repoAliases(assets);
  } catch (error) {
    if (error instanceof Defer) return deferNow(error.message);
    throw error;
  }
  const found: Evidence = { rows: [], events: [], refRepos: new Map() };
  let oldest = 0;
  for (const [, row] of entriesOf(folder, undefined, true)) {
    const label =
      typeof row.ref === "string" && pyStrip(row.ref) !== "" ? (cleanRef(row.ref) ?? "item") : null;
    const ref = label ?? idOf(row.ref);
    const repo = label === null ? null : canonRepo(row.repo, aliases);
    if (label !== null && repo !== null) {
      const prev = found.refRepos.get(label);
      found.refRepos.set(label, prev === undefined || prev === repo ? repo : null);
    }
    const event = idOf(row.event);
    if (event === "runtime-evidence") deferNow("runtime evidence needs Python");
    if (event === "usage") {
      if (row.role !== "orchestrator" || (wanted !== "" && label !== wanted)) continue;
      oldest = appendUsage(found.rows, projectUsage(row, ref, aliases), last, oldest);
      continue;
    }
    const q = qualityEvent(event, row, ref, aliases);
    if (q !== undefined) found.events.push(q);
  }
  if (oldest !== 0) found.rows = found.rows.slice(oldest).concat(found.rows.slice(0, oldest));
  return found;
}

export function requireModelled(
  folder: string,
  checkTiers: () => void,
  { rows, events }: Evidence,
): void {
  if (events.length > 0) {
    const plans = plansEntries(join(folder, "plans"));
    if (plans !== undefined && events.some((e) => e[1] === null && e[3] !== null && e[2] !== null))
      deferNow("plan owners need Python");
  }
  if (rows.some((r) => r.refresh)) deferNow("refresh comparisons need Python");
  if (rows.some((r) => r.tier === 2)) deferNow("a fast service tier needs Python");
  if (rows.some((r) => r.tier === 1)) checkTiers();
}

const scopeKey = (...parts: (string | null)[]): string => JSON.stringify(parts);
/** Per-row 6-bit mask: bits 0..2 = eligible, bits 3..5 = positive. */
export type Derived = {
  masks: number[];
  starts: (number | undefined)[];
  inRange: number;
  unlinked: number;
};

function indexEvents(events: readonly QEvent[], now: number) {
  const [recorded, positives] = [new Map<string, number[]>(), new Map<string, number[]>()];
  for (const [stamp, thread, repo, ref, configured, matches] of events) {
    if (stamp > now) continue;
    const scopes =
      thread !== null
        ? [scopeKey("thread", thread, ref), scopeKey("any-item", thread, null)]
        : ref !== null && repo !== null
          ? [scopeKey("item", repo, ref)]
          : [];
    for (const scope of scopes)
      for (let i = 0; i < 3; i++) {
        if ((configured & (1 << i)) === 0) continue;
        const key = `${scope}\0${i}`;
        push(recorded, key, stamp);
        if ((matches & (1 << i)) !== 0) push(positives, key, stamp);
      }
  }
  for (const list of recorded.values()) list.sort((a, b) => a - b);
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

export function derivedQuality({ rows, events, refRepos }: Evidence, now: number): Derived {
  const { recorded, positives } = indexEvents(events, now);
  const masks: number[] = [];
  const starts: (number | undefined)[] = [undefined, undefined, undefined];
  let [inRange, unlinked] = [0, 0];
  for (const row of rows) {
    const scopes = rowScopes(row, refRepos);
    let mask = 0;
    if (scopes.length === 0) unlinked++;
    const start = row.observedAt;
    if (start !== undefined && scopes.length > 0 && WINDOW_SECONDS <= now - start) {
      const end = start + WINDOW_SECONDS;
      for (let i = 0; i < 3; i++)
        for (const scope of scopes) {
          const key = `${scope}\0${i}`;
          const ts = recorded.get(key);
          const since = ts?.[0];
          if (ts === undefined || since === undefined) continue;
          if (hasInRange(ts, start, end)) inRange |= 1 << i;
          starts[i] = Math.min(starts[i] ?? since, since);
          if (start >= since)
            mask |= (1 << i) | (hasInRange(positives.get(key), start, end) ? 8 << i : 0);
        }
    }
    masks.push(mask);
  }
  return { masks, starts, inRange, unlinked };
}
