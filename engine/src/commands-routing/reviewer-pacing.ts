// The quota readings behind a reviewer offer: `_pacing_windows` and what orch_quota_pacing.py and
// `window_pace_state` derive from them. Whatever would change the order or add a pace line defers;
// only the spare-capacity projection, which prints an advisory, is answered.
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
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
const CADENCES = new Map([
  ["session", DAY / 4.8],
  ["5h", DAY / 4.8],
  ["daily", DAY],
  ["24h", DAY],
  ["weekly", 7 * DAY],
  ["7d", 7 * DAY],
  ["monthly", 30 * DAY],
  ["30d", 30 * DAY],
]);

const windowsOf = (scope: YamlMap): YamlMap[] => {
  const windows = scope.get("windows");
  return Array.isArray(windows) ? windows.filter((one): one is YamlMap => one instanceof Map) : [];
};

/** `infer_probe`: the probe an `avoid` or metered pool never gets, else its own or its id's. */
function probeKind(pool: YamlMap): YamlValue | undefined {
  if (pool.get("policy") === "avoid") return undefined;
  const probe = pool.get("probe");
  const own = probe instanceof Map ? probe.get("kind") : undefined;
  if (own !== undefined && models.truthy(own)) return own;
  const id = pool.get("id");
  if (models.truthy(pool.get("pay_per_use")) || typeof id !== "string") return undefined;
  return id.toLowerCase();
}

/** `partitions_quota`: the pool's groups are separate pools rather than per-model caps. */
export function partitions(pool: YamlMap): boolean {
  if (probeKind(pool) === "antigravity") return true;
  const groups = pool.get("groups");
  return (
    Array.isArray(groups) &&
    groups.some(
      (g) => g instanceof Map && (models.truthy(g.get("window")) || windowsOf(g).length > 0),
    )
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
  used: number;
  duration: number;
  /** Milliseconds. */
  reset: number;
  observed: number;
  /** Only the plain pace reads a scope no probe has answered. */
  unprobed: boolean;
};

function reading(scope: YamlMap, window: YamlMap, now: models.Now): Reading | undefined {
  const used = window.get("used_percent");
  if (models.truthy(window.get("informational"))) return undefined;
  if (typeof used !== "number" || used < 0 || used > 100) return undefined;
  const given = window.get("window");
  const raw = typeof given === "string" ? strip(given).toLowerCase() : "";
  const label = ALIASES.get(raw) ?? raw;
  const reset = models.parseTime(window.get("resets_at"), now);
  const at = window.has("observed_at") ? window.get("observed_at") : scope.get("observed_at");
  const observed = models.parseTime(at, now);
  const duration = length(label, window.get("resets_at"));
  if (reset === undefined || observed === undefined || duration === undefined) return undefined;
  const unprobed = models.truthy(scope.get("unprobed"));
  return { used, duration, reset, observed, unprobed };
}

/** `_pacing_windows`: the windows that bind an offer, a scope without any counting as one. */
function readings(pool: YamlMap, group: YamlMap | undefined, now: models.Now): Reading[] {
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
      const one = reading(scope, window, now);
      if (one !== undefined) found.push(one);
    }
  }
  return found;
}

type Pacing = {
  /** Over the plain elapsed-share margin of 1.5, which penalises a normal or preserve rung. */
  over: boolean;
  /** `quota_surplus`: capacity projected to expire unused near a reset. */
  surplus: number;
};

/** The pace readings of a window observed inside itself; the pace-aware margin reorders, so it defers. */
function plain(one: Reading, now: models.Now, result: Pacing): void {
  const { used, duration, reset, observed } = one;
  if (!(reset - duration <= observed && observed <= now.ms)) return;
  const elapsed = (100 * (duration - (reset - now.ms))) / duration;
  if (!one.unprobed && used - elapsed > 10) deferNow("over pace");
  if (used >= 25 && used - 1.5 * elapsed > 0) result.over = true;
}

/** `quota_pacing.projections` on a recent reading: the high-risk reserve and the spare capacity. */
function project(one: Reading, now: models.Now, offer: Offer, result: Pacing): void {
  const { used, duration, reset, observed } = one;
  const elapsed = duration - (reset - observed);
  const age = (now.ms - observed) / 60_000;
  if (!(age >= 0 && age < 120) || elapsed <= 0) return;
  const projected = used * (duration / elapsed);
  const eligible = elapsed >= duration * 0.1 && used >= 25;
  const reserved = !offer.highRisk && offer.policy !== "ending" && offer.policy !== "spend-first";
  if (reserved && eligible && projected >= 85) deferNow("quota reserve");
  if (offer.spends && (100 * (reset - now.ms)) / duration <= 15)
    result.surplus = Math.max(result.surplus, 2.5 * Math.max(0, 1 - projected / 100));
}

type Offer = { highRisk: boolean; policy: string; spends: boolean };

/** What `select` reads off one offer's windows under the default `quota` and `select` preferences. */
export function pacing(
  pool: YamlMap,
  group: YamlMap | undefined,
  now: models.Now,
  offer: Offer,
): Pacing {
  const result: Pacing = { over: false, surplus: 0 };
  if (pool.get("manual_reset") === true) return result;
  for (const one of readings(pool, group, now)) {
    if (one.reset <= now.ms) continue;
    plain(one, now, result);
    if (!one.unprobed) project(one, now, offer, result);
  }
  return result;
}

/** `candidate_next_reset`, in milliseconds: the soonest announced renewal, else infinity. */
export function nextReset(
  pool: YamlMap,
  group: YamlMap | undefined,
  ending: boolean,
  now: models.Now,
): number {
  const at = (value: YamlValue | undefined): number | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") deferNow("a reset that is not text");
    const cadence = CADENCES.get(strip(value).toLowerCase());
    const time = cadence === undefined ? models.parseTime(value, now) : now.ms + cadence;
    return time !== undefined && time > now.ms ? time : undefined;
  };
  if (pool.size === 0) return Infinity;
  const renews = ending && models.truthy(pool.get("renews")) ? at(pool.get("renews")) : undefined;
  if (renews !== undefined) return renews;
  const first = group === undefined ? pool.get("resets_at") : group.get("resets_at");
  const times = [first, pool.get("resets"), pool.get("renews")].map(at);
  return Math.min(Infinity, ...times.filter((time) => time !== undefined));
}
