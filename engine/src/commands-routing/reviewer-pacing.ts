import { preferenceBoolean, preferenceNumber, preferenceString } from "../core/entry.ts";
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { roundHalfEven } from "../outcomes/fit.ts";
import { pythonRegex } from "../parity/regex.ts";
import { truthy } from "../reviewer-selection/catalog.ts";
import { modelGroup, modelPolicy } from "../reviewer-selection/policy.ts";
import { modelLock, parseTime, scopeState, type Now } from "../reviewer-selection/quota.ts";
import { deferNow } from "./types.ts";

const DURATION = pythonRegex(String.raw`^([1-9][0-9]{0,5})([mhdw])\Z`);
const SECONDS: Record<string, number> = { m: 60, h: 3600, d: 86400, w: 604800 };
const ALIASES = new Map([
  ["weekly", "7d"],
  ["seven_day", "7d"],
  ["five_hour", "5h"],
  ["session", "5h"],
  ["daily", "1d"],
]);
const DAY = 86_400_000;
export const CADENCES = new Map([
  ["session", DAY / 4.8],
  ["5h", DAY / 4.8],
  ["daily", DAY],
  ["24h", DAY],
  ["weekly", 7 * DAY],
  ["7d", 7 * DAY],
  ["monthly", 30 * DAY],
  ["30d", 30 * DAY],
]);

export const windowsOf = (scope: YamlMap): YamlMap[] => {
  const windows = scope.get("windows");
  return Array.isArray(windows) ? windows.filter((one): one is YamlMap => one instanceof Map) : [];
};

/** `infer_probe`: the probe an `avoid` or metered pool never gets, else its own or its id's. */
function probeKind(pool: YamlMap): YamlValue | undefined {
  if (pool.get("policy") === "avoid") return undefined;
  const probe = pool.get("probe");
  const own = probe instanceof Map ? probe.get("kind") : undefined;
  if (own !== undefined && truthy(own)) return own;
  const id = pool.get("id");
  if (truthy(pool.get("pay_per_use")) || typeof id !== "string") return undefined;
  return id.toLowerCase();
}

/** `partitions_quota`: the pool's groups are separate pools rather than per-model caps. */
export function partitions(pool: YamlMap): boolean {
  if (probeKind(pool) === "antigravity") return true;
  const groups = pool.get("groups");
  return (
    Array.isArray(groups) &&
    groups.some((g) => g instanceof Map && (truthy(g.get("window")) || windowsOf(g).length > 0))
  );
}

/** `_window_seconds` of a monthly window: back to the same day of the month before, or to that
 * month's last day, on the calendar of the reset's own offset. `resets` has parsed already. */
function monthly(resets: string): number | undefined {
  const text = strip(resets);
  const [year, month, day] = [text.slice(0, 4), text.slice(5, 7), text.slice(8, 10)].map(Number);
  if (year === 1 && month === 1) return undefined;
  const previous = new Date(0);
  // Day zero is the last day of the month before.
  previous.setUTCFullYear(year ?? 0, (month ?? 0) - 1, 0);
  return Math.max(previous.getUTCDate(), day ?? 0) * DAY;
}

function length(label: string, resets: YamlValue | undefined): number | undefined {
  if (label === "monthly") return typeof resets === "string" ? monthly(resets) : undefined;
  const match = DURATION.exec(label);
  if (match === null) return undefined;
  return Number(match[1]) * (SECONDS[match[2] ?? ""] ?? 0) * 1000;
}

type Reading = {
  label: string;
  resetText: YamlValue | undefined;
  budget: boolean;
  used: number;
  duration: number;
  /** Milliseconds. */
  reset: number;
  observed: number;
  /** Only the plain pace reads a scope no probe has answered. */
  unprobed: boolean;
};

function usage(pool: YamlMap, window: YamlMap, budget: boolean, label: string): number | undefined {
  let used = window.get("used_percent");
  const limit = pool.get("budget_usd");
  if (budget) {
    const period = pool.get("budget_window");
    if (typeof limit !== "number" || limit <= 0 || typeof period !== "string") return undefined;
    const name = strip(period).toLowerCase();
    if ((ALIASES.get(name) ?? name) !== label) return undefined;
    const spent = window.get("spent_usd");
    if (spent !== undefined) {
      if (typeof spent !== "number" || spent < 0) return undefined;
      used = 100 * (spent / limit);
    }
  }
  if (typeof used !== "number" || used < 0 || (used > 100 && !(budget && window.has("spent_usd"))))
    return undefined;
  return used;
}

function reading(pool: YamlMap, scope: YamlMap, window: YamlMap, now: Now): Reading | undefined {
  if (truthy(window.get("informational"))) return undefined;

  const budget = pool.get("pay_per_use") === true;
  const given = window.get("window") ?? (budget ? pool.get("budget_window") : undefined);
  if (typeof given !== "string") return undefined;
  const raw = strip(given).toLowerCase();
  const label = ALIASES.get(raw) ?? raw;
  const used = usage(pool, window, budget, label);
  if (used === undefined) return undefined;
  const resetText = window.get("resets_at");
  const reset = parseTime(resetText, now);
  const at = window.has("observed_at") ? window.get("observed_at") : scope.get("observed_at");
  const observed = parseTime(at, now);
  const duration = length(label, resetText);
  if (reset === undefined || observed === undefined || duration === undefined) return undefined;
  const unprobed = truthy(scope.get("unprobed"));
  return { label: given, resetText, budget, used, duration, reset, observed, unprobed };
}

/** `_pacing_windows`: the windows that bind an offer, a scope without any counting as one. */
function readings(pool: YamlMap, group: YamlMap | undefined, now: Now): Reading[] {
  const scopes: YamlMap[] = [];
  const separate =
    group !== undefined && group.size > 0 && partitions(pool) && windowsOf(pool).length === 0;
  if (!separate) scopes.push(pool);
  if (group !== undefined) scopes.push(group);
  const found: Reading[] = [];
  for (const scope of scopes) {
    if (scope.size === 0) continue;
    const sampled = windowsOf(scope);
    for (const window of sampled.length > 0 ? sampled : [scope]) {
      const one = reading(pool, scope, window, now);
      if (one !== undefined) found.push(one);
    }
  }
  return found;
}

/** `_quota_pace`'s second value: the pool is configured and no binding window is complete. */
export function paceMissing(pool: YamlMap, group: YamlMap | undefined, now: Now): boolean {
  if (pool.get("manual_reset") === true || (pool.size === 0 && (group?.size ?? 0) === 0))
    return false;
  return !readings(pool, group, now).some(
    ({ used, reset, duration, observed }) =>
      used <= 100 && reset > now.ms && reset - duration <= observed && observed <= now.ms,
  );
}

/** Python compares the T3 threshold only for an eligible, over-pace offer. */
export function overPace(pool: YamlMap, group: YamlMap | undefined, now: Now): boolean {
  if (pool.get("manual_reset") === true) return false;
  return readings(pool, group, now).some(
    ({ budget, used, reset, duration, observed }) =>
      !budget &&
      reset > now.ms &&
      reset - duration <= observed &&
      observed <= now.ms &&
      used >= 25 &&
      used > 1.5 * ((100 * (duration / 1000 - (reset / 1000 - now.ms / 1000))) / (duration / 1000)),
  );
}

/** `_select_manual_reset` previews only when an offer of a `manual_reset` pool is exhausted. */
export function requireNoResetPreview(
  pool: YamlMap,
  status: string,
  mid: string,
  model: YamlMap | undefined,
  now: Now,
  avoid: Parameters<typeof modelPolicy>[4],
): void {
  if (pool.get("manual_reset") !== true) return;
  // exhausted_tier_candidates skips metered and avoided offers before checking locks.
  if (
    pool.get("pay_per_use") === true ||
    modelPolicy(pool, mid, model, undefined, avoid) === "avoid"
  )
    return;
  const group = modelGroup(pool, mid, model);
  const lock = modelLock(group, mid, model, now);
  if (
    status === "exhausted" ||
    (group !== undefined && scopeState(group, now).status === "exhausted") ||
    (lock?.until !== undefined && !lock.expired)
  )
    deferNow("a manual reset may be offered");
}

type Excess = { excess: number; detail: string };
export type Pacing = {
  down?: { effort: string; key: number[] };
  flat?: Excess;
  aware?: Excess;
  valid: boolean;
  penalty: number;
  surplus: number;
  applied: boolean;
};

function settings(assets: YamlMap) {
  const rawAge = preferenceNumber(assets, "quota.reading_max_age_minutes", 120);
  const rawReserve = preferenceNumber(assets, "quota.high_risk_reserve_percent", 15);
  return {
    mode: preferenceString(assets, "quota.pacing", "advisory"),
    age: rawAge >= 0 ? rawAge : 120,
    reserve: rawReserve >= 0 && rawReserve <= 100 ? rawReserve : 15,
    aware: preferenceBoolean(assets, "select.pace_aware", true),
    margin: preferenceNumber(assets, "select.pace_margin_pct", 10),
  };
}
type Options = ReturnType<typeof settings>;
type Offer = { highRisk: boolean; policy: string; spends: boolean };

function describe(used: number, label: string, elapsed: number, options: Options): string {
  if (
    !pythonRegex(String.raw`^[a-zA-Z0-9_]+\Z`).test(label) ||
    (used * 10) % 1 === 0.5 ||
    Number(options.margin.toPrecision(6)) !== options.margin ||
    (options.margin > 0 && options.margin < 0.0001)
  )
    deferNow("over pace");
  return (
    Number(used.toFixed(1)) + "% used, " + roundHalfEven(elapsed) + "% of " + label + " elapsed"
  );
}

function plain(one: Reading, now: Now, result: Pacing, options: Options): void {
  const { used, duration, reset, observed, label } = one;
  if (one.budget || !(reset - duration <= observed && observed <= now.ms)) return;
  const elapsed = (100 * (duration / 1000 - (reset / 1000 - now.ms / 1000))) / (duration / 1000);
  const flat = used - 1.5 * elapsed;
  const excess = used - elapsed;
  const valid = options.aware && !one.unprobed;
  result.valid ||= valid;
  if (!(used >= 25 && flat > 0) && !(valid && excess > options.margin)) return;
  const detail = describe(used, label, elapsed, options);
  if (
    used >= 25 &&
    flat > 0 &&
    (!result.flat ||
      flat > result.flat.excess ||
      (flat === result.flat.excess && detail > result.flat.detail))
  )
    result.flat = { excess: flat, detail };
  if (valid && excess > options.margin && (!result.aware || excess > result.aware.excess))
    result.aware = { excess, detail: detail + ", margin " + options.margin + "%" };
}

function projection(one: Reading, now: Now, options: Options) {
  const { used, duration, reset, observed } = one;
  const elapsed = duration / 1000 - (reset - observed) / 1000;
  const age = (now.ms - observed) / 60_000;
  if (!(age >= 0 && age < options.age) || elapsed <= 0) return;
  const projected = used * (duration / 1000 / elapsed);
  if (!Number.isFinite(projected)) return;
  const eligible = elapsed >= (duration / 1000) * 0.1 && (one.budget || used >= 25);
  return { projected, eligible };
}

function project(one: Reading, now: Now, offer: Offer, result: Pacing, options: Options): void {
  const value = projection(one, now, options);
  if (value === undefined) return;
  const { projected, eligible } = value;
  const reserved = !offer.highRisk && offer.policy !== "ending" && offer.policy !== "spend-first";
  const threshold = 100 - options.reserve;
  if (one.budget) {
    if (eligible && projected >= 100)
      result.penalty = Math.max(result.penalty, 1 + Math.min(1, (projected - 100) / 100));
    return;
  }
  if (reserved && eligible && options.reserve > 0 && projected >= threshold)
    result.penalty = Math.max(
      result.penalty,
      1 + (Math.min(projected, 100) - threshold) / options.reserve,
    );
  if (offer.spends && (100 * (one.reset - now.ms)) / one.duration <= 15)
    result.surplus = Math.max(result.surplus, 2.5 * Math.max(0, 1 - projected / 100));
}

export type HistoryProjection = {
  label: string;
  reset: number;
  resetText: YamlValue | undefined;
  value: number;
  budgetUsd?: number;
};

/** History also renders projections in legacy mode, and includes low-use windows near reset. */
export function historyProjections(
  pool: YamlMap,
  group: YamlMap | undefined,
  now: Now,
  assets: YamlMap,
): HistoryProjection[] {
  if (pool.get("manual_reset") === true) return [];
  const options = settings(assets);
  return readings(pool, group, now).flatMap((one) => {
    if (one.unprobed || one.reset <= now.ms) return [];
    const result = projection(one, now, options);
    if (
      result === undefined ||
      (!result.eligible &&
        (one.budget || (100 * ((one.reset - now.ms) / 1000)) / (one.duration / 1000) > 15))
    )
      return [];
    const raw = strip(one.label).toLowerCase();
    const budgetUsd =
      one.budget && typeof pool.get("budget_usd") === "number"
        ? (pool.get("budget_usd") as number)
        : undefined;
    return [
      {
        label: ALIASES.get(raw) ?? raw,
        reset: one.reset,
        resetText: one.resetText,
        value: result.projected,
        ...(budgetUsd === undefined ? {} : { budgetUsd }),
      },
    ];
  });
}

export function pacing(
  pool: YamlMap,
  group: YamlMap | undefined,
  now: Now,
  offer: Offer,
  assets: YamlMap = new Map(),
): Pacing {
  const options = settings(assets);
  const result: Pacing = { valid: false, penalty: 0, surplus: 0, applied: options.mode === "on" };
  if (pool.get("manual_reset") === true) return result;
  // surplus excludes a declared premium tier even when the offer resolves to default.
  const tier = pool.get("service_tier");
  const premium = tier === "fast" || tier === "fast-when-approved" || tier === "ultrafast";
  const eligible = premium ? { ...offer, spends: false } : offer;
  for (const one of readings(pool, group, now)) {
    if (one.reset <= now.ms) continue;
    plain(one, now, result, options);
    if (!one.unprobed && options.mode !== "legacy") project(one, now, eligible, result, options);
  }
  return result;
}

/** `candidate_next_reset`, in milliseconds: the soonest announced renewal, else infinity. */
export function nextReset(
  pool: YamlMap,
  group: YamlMap | undefined,
  ending: boolean,
  now: Now,
): number {
  const at = (value: YamlValue | undefined): number | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") deferNow("a reset that is not text");
    const cadence = CADENCES.get(strip(value).toLowerCase());
    const time = cadence === undefined ? parseTime(value, now) : now.ms + cadence;
    return time !== undefined && time > now.ms ? time : undefined;
  };
  if (pool.size === 0) return Infinity;
  const renews = ending && truthy(pool.get("renews")) ? at(pool.get("renews")) : undefined;
  if (renews !== undefined) return renews;
  const first = group === undefined ? pool.get("resets_at") : group.get("resets_at");
  const times = [first, pool.get("resets"), pool.get("renews")].map(at);
  return Math.min(Infinity, ...times.filter((time) => time !== undefined));
}
