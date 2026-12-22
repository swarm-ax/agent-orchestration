import { isAscii } from "../commands/review/report-text.ts";
// Quota state of a provider pool or group (orch_dispatch_quota.py, orch_core.py): `parse_time`,
// `_scope_state`, `provider_state`, `group_state` and `model_lock`. Times are epoch milliseconds.
// A timestamp whose reading depends on Python's `fromisoformat` beyond the plain ISO forms raises
// Defer, so Python decides it.
import { strip } from "../core/yaml.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import type { CatalogModel } from "./catalog.ts";
import { truthy } from "./catalog.ts";
import { checkPools, pools, providerConfig } from "./exposed.ts";
import { modelKeys } from "./policy.ts";
import { Defer, digits, norm } from "./text.ts";

/** The clock of a call: epoch milliseconds, and the UTC offset a timestamp without one gets. */
export type Now = { readonly ms: number; readonly offsetMinutes: number };

const MINUTE = 60_000;

function defer(what: string): never {
  throw new Defer(`reviewer selection: ${what}`);
}

const num = (text: string, from: number, count: number): number =>
  Number(text.slice(from, from + count));

/** The instant of a calendar date and time of day, or undefined for a date that does not exist. */
function instant(
  year: number,
  month: number,
  day: number,
  clock: readonly number[],
): number | undefined {
  if (year < 1) return undefined;
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, day);
  at.setUTCHours(clock[0] ?? 0, clock[1] ?? 0, clock[2] ?? 0, clock[3] ?? 0);
  return at.getUTCMonth() === month - 1 ? at.getTime() : undefined;
}

const dateShape = (text: string): boolean =>
  text.length >= 10 &&
  digits(text, 0, 4) &&
  text.charAt(4) === "-" &&
  digits(text, 5, 2) &&
  text.charAt(7) === "-" &&
  digits(text, 8, 2);

/** `HH:MM[:SS[.fff]]` at `from`: the clock parts and the end of the time, else undefined. */
function clockAt(text: string, from: number): { clock: number[]; end: number } | undefined {
  if (!digits(text, from, 2) || text.charAt(from + 2) !== ":" || !digits(text, from + 3, 2))
    return undefined;
  const clock = [num(text, from, 2), num(text, from + 3, 2), 0, 0];
  let end = from + 5;
  if (text.charAt(end) === ":" && digits(text, end + 1, 2)) {
    clock[2] = num(text, end + 1, 2);
    end += 3;
    if (text.charAt(end) === ".") {
      let count = 0;
      while (digits(text, end + 1 + count, 1)) count++;
      if (count < 1 || count > 3) return undefined;
      clock[3] = Number(text.slice(end + 1, end + 1 + count).padEnd(3, "0"));
      end += 1 + count;
    }
  }
  const [hours, minutes, seconds] = clock as [number, number, number, number];
  return hours > 23 || minutes > 59 || seconds > 59 ? undefined : { clock, end };
}

/** The `±HH:MM` offset that ends the text, in minutes; "" means none; undefined is another shape. */
function offsetOf(text: string, from: number): number | "" | undefined {
  if (from === text.length) return "";
  const sign = text.charAt(from);
  if (text.length !== from + 6 || (sign !== "+" && sign !== "-")) return undefined;
  if (!digits(text, from + 1, 2) || text.charAt(from + 3) !== ":" || !digits(text, from + 4, 2))
    return undefined;
  const hours = num(text, from + 1, 2);
  const minutes = num(text, from + 4, 2);
  if (hours > 23 || minutes > 59) return undefined;
  return (sign === "-" ? -1 : 1) * (hours * 60 + minutes);
}

function hasDigit(text: string): boolean {
  for (let at = 0; at < text.length; at++) if (digits(text, at, 1)) return true;
  return false;
}

/** `parse_time(s, now)`: the instant of an ISO date or datetime, or undefined when Python gives None. */
export function parseTime(value: YamlValue | undefined, now: Now): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return defer("a timestamp is not text");
  let text = strip(value);
  if (text === "") return undefined;
  if (!isAscii(text)) return defer("a timestamp has non-ASCII text");
  if (text.endsWith("Z")) text = `${text.slice(0, -1)}+00:00`;
  if (!dateShape(text))
    return hasDigit(text) ? defer("a timestamp has an unusual form") : undefined;
  const [year, month, day] = [num(text, 0, 4), num(text, 5, 2), num(text, 8, 2)];
  if (text.length === 10) {
    const day0 = instant(year, month, day, [23, 59, 59]);
    return day0 === undefined ? undefined : day0 - now.offsetMinutes * MINUTE;
  }
  const time = text.charAt(10) === "T" || text.charAt(10) === " " ? clockAt(text, 11) : undefined;
  const offset = time === undefined ? undefined : offsetOf(text, time.end);
  if (time === undefined || offset === undefined) return defer("a timestamp has an unusual form");
  const local = instant(year, month, day, time.clock);
  return local === undefined
    ? undefined
    : local - (offset === "" ? now.offsetMinutes : offset) * MINUTE;
}

/** `_sampled_windows(scope)`: the mapping entries of `scope.windows`. */
function sampledWindows(scope: YamlMap): YamlMap[] {
  const windows = scope.get("windows");
  return Array.isArray(windows)
    ? windows.filter((item): item is YamlMap => item instanceof Map)
    : [];
}

/** `_scope_exhausted_until(scope, now)`. */
function exhaustedUntil(scope: YamlMap, now: Now): number | undefined {
  const windows = sampledWindows(scope).filter((window) => window.get("status") === "exhausted");
  const resets = windows.map((window) => parseTime(window.get("resets_at"), now));
  if (resets.includes(undefined)) return undefined;
  const lockSource = scope.get("exhausted_until");
  const lock = parseTime(
    truthy(lockSource) ? lockSource : windows.length > 0 ? undefined : scope.get("resets_at"),
    now,
  );
  const all = lock === undefined ? resets : [...resets, lock];
  let latest: number | undefined;
  for (const reset of all)
    if (reset !== undefined && (latest === undefined || reset > latest)) latest = reset;
  return latest;
}

/** The status of a scope and whether an exhaustion has run out; other status values read as "". */
export type ScopeState = { readonly status: string; readonly expired: boolean };

/** `_scope_state(scope, now)`. */
export function scopeState(scope: YamlMap, now: Now): ScopeState {
  const raw = scope.has("status") ? scope.get("status") : "ok";
  const status = typeof raw === "string" ? raw : "";
  if (status !== "exhausted") return { status, expired: false };
  const until = exhaustedUntil(scope, now);
  if (until === undefined || until > now.ms) return { status, expired: false };
  const low = sampledWindows(scope).some((window) => {
    if (window.get("status") !== "low") return false;
    const reset = parseTime(window.get("resets_at"), now);
    return reset === undefined || reset > now.ms;
  });
  return { status: low ? "low" : "ok", expired: true };
}

/** `provider_state(assets, pid, now)`: the pool, its status, and whether an exhaustion expired. */
export function providerState(
  assets: YamlMap,
  provider: string,
  now: Now,
): { pool: YamlMap } & ScopeState {
  const rows = pools(assets);
  checkPools(rows);
  const pool = providerConfig(rows, provider) ?? new Map();
  return { pool, ...scopeState(pool, now) };
}

/** `model_lock(g, mid, model, now)`: the model's own lock in a group, or undefined without one. */
export function modelLock(
  group: YamlMap | undefined,
  mid: string,
  model: CatalogModel | undefined,
  now: Now,
): { until: number | undefined; expired: boolean } | undefined {
  const locks = group?.get("exhausted_models");
  if (!(locks instanceof Map)) return undefined;
  const keys = modelKeys(mid, model);
  const matches: (number | undefined)[] = [];
  for (const [key, value] of locks) if (keys.has(norm(key))) matches.push(parseTime(value, now));
  if (matches.length === 0) return undefined;
  let until: number | undefined;
  for (const at of matches) if (at !== undefined && (until === undefined || at > until)) until = at;
  return { until, expired: until === undefined || until <= now.ms };
}
