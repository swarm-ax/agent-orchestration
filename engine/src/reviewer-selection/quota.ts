// Quota state of a provider pool or group (orch_dispatch_quota.py, orch_core.py): `parse_time`,
// `_scope_state`, `provider_state`, `group_state` and `model_lock`. Times are epoch milliseconds.
import { strip } from "../core/yaml.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import type { CatalogModel } from "./catalog.ts";
import { truthy } from "./catalog.ts";
import { checkPools, pools, providerConfig } from "./exposed.ts";
import { modelKeys } from "./policy.ts";
import { yamlSpelling, norm } from "./text.ts";

/** The clock of a call: epoch milliseconds, and the UTC offset a timestamp without one gets. */
export type Now = { readonly ms: number; readonly offsetMinutes: number };

const MINUTE = 60_000;

const DAY = 86_400_000;
const CALENDAR = pythonRegex(String.raw`^([0-9]{4})(-?)([0-9]{2})\2([0-9]{2})`);
const WEEK = pythonRegex(
  String.raw`^([0-9]{4})(-?)W([0-9]{2})(?:\2([0-9])(?:(?![0-9])|(?<=W[0-9]{3})(?=[0-9](?:[0-9]{2})*(?![0-9]))))?`,
);
const CLOCK = String.raw`([0-9]{2})(?:(?<separator>:?)([0-9]{2})(?:\k<separator>([0-9]{2})(?:(?:[.,]|(?<=[0-9]{6})(?=[0-9]{2}))([0-9]+))?)?)?`;
// The offset is cut off first, so a long fraction is scanned once.
const TIME = pythonRegex(String.raw`^.([^+Z-]*)([+-].+)?\Z`, "s");
const CLOCK_HEAD = pythonRegex(String.raw`^${CLOCK}`);
const ASCII = pythonRegex(String.raw`^[\0-\x7f]*\Z`);
const ONE_IGNORED = pythonRegex(String.raw`^[^0-9]?\Z`);
const OFFSET = pythonRegex(String.raw`^([+-])${CLOCK}\Z`);
const OFFSET_FRACTION = pythonRegex(String.raw`([+-][0-9:]+)[.,]([0-9]{1,6})[0-9]*\Z`);

function calendarStamp(year: number, month: number, day: number): number | undefined {
  if (year < 1 || year > 9999) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.getTime() : undefined;
}

function weekStamp(year: number, week: number, day: number): number | undefined {
  if (day < 1 || day > 7 || week < 1 || week > 53) return undefined;
  const jan4 = calendarStamp(year, 1, 4) ?? NaN;
  const monday = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY;
  const start = monday + (week - 1) * 7 * DAY;
  const stamp = start + (day - 1) * DAY;
  if (
    new Date(start + 3 * DAY).getUTCFullYear() !== year ||
    new Date(stamp).getUTCFullYear() > 9999
  )
    return undefined;
  return stamp;
}

type DatePart = { ms: number; rest: string; endOfDay: boolean };

function datePart(text: string): DatePart | undefined {
  const calendar = CALENDAR.exec(text);
  const week = calendar === null ? WEEK.exec(text) : null;
  const match = calendar ?? week;
  if (match === null) return undefined;
  const [year, part, day] = [Number(match[1]), Number(match[3]), Number(match[4] ?? 1)];
  const ms = week === null ? calendarStamp(year, part, day) : weekStamp(year, part, day);
  return ms === undefined
    ? undefined
    : {
        ms,
        rest: text.slice(match[0].length),
        endOfDay: week === null && match[2] === "-",
      };
}

/**
 * An instant in microseconds, and the part that supported Python versions read differently: an
 * hour 24, or a decimal point without digits or an offset under one second (`text`).
 */
type Instant = { micros: number; split: "" | "hour24" | "text" };

const fraction = (raw: string | undefined): number =>
  Number((raw ?? "").slice(0, 6).padEnd(6, "0"));

function zoneOffset(zone: string): Instant | undefined {
  const match = OFFSET.exec(zone);
  if (match === null) return undefined;
  const seconds = Number(match[2]) * 3600 + Number(match[4] ?? 0) * 60 + Number(match[5] ?? 0);
  if (seconds >= 86_400) return undefined;
  const part = fraction(match[6]);
  if (seconds === 0) return { micros: 0, split: part > 0 ? "text" : "" };
  return { micros: (match[1] === "-" ? -1 : 1) * (seconds * 1_000_000 + part), split: "" };
}

const localOffset = (micros: number | undefined): Instant | undefined =>
  micros === undefined ? undefined : { micros, split: "" };

/**
 * CPython ignores some text between the clock and the offset: one byte after a clock without a
 * fraction, anything after six fraction digits and nothing after fewer.
 */
function ignored(rest: string, digits: string | undefined): boolean {
  if (rest === "") return true;
  return digits === undefined ? rest.length === 1 && ASCII.test(rest) : digits.length >= 6;
}

/** The time of day in microseconds, or undefined when no supported Python reads it. */
function clockMicros(
  date: DatePart,
  time: RegExpExecArray,
  rest: string,
  modern = false,
): number | undefined {
  const [h, m, s] = [Number(time[1]), Number(time[3] ?? 0), Number(time[4] ?? 0)];
  if (h > 24 || m > 59 || s > 59) return undefined;
  const micros = (h * 3600 + m * 60 + s) * 1_000_000 + fraction(time[5]);
  if (h < 24) return micros;
  // Only Python 3.14 accepts hour 24, so its rarer spellings stay rejected.
  const last = new Date(date.ms + DAY).getUTCFullYear() > 9999;
  return (!modern && !ONE_IGNORED.test(rest)) || last || micros > DAY * 1000 ? undefined : micros;
}

type InstantWithOffset = Instant & { offsetMicros: number };

function timeOf(
  date: DatePart,
  offset: number | undefined,
  modern = false,
): InstantWithOffset | undefined {
  const parts = TIME.exec(date.rest);
  const text = parts?.[1] ?? "";
  const time = CLOCK_HEAD.exec(text);
  if (time === null) return undefined;
  const [rest, tz] = [text.slice(time[0].length), parts?.[2]];
  if (tz === undefined ? rest !== "" : !ignored(rest, time[5])) return undefined;
  const clock = clockMicros(date, time, rest, modern);
  const zone = tz === undefined ? localOffset(offset) : zoneOffset(tz);
  if (clock === undefined || zone === undefined) return undefined;
  const micros = date.ms * 1000 + clock - zone.micros;
  const barePoint = time[5] === undefined && (rest === "." || rest === ",");
  if (time[1] === "24") return { micros, offsetMicros: zone.micros, split: "hour24" };
  return { micros, offsetMicros: zone.micros, split: barePoint ? "text" : zone.split };
}

function isoTimeWithOffset(
  text: string,
  offset?: number,
  endOfDay = DAY - 1000,
  modern = false,
): InstantWithOffset | undefined {
  const normalized = text.endsWith("Z") ? `${text.slice(0, -1)}+00:00` : text;
  const date = datePart(normalized);
  if (date === undefined) return undefined;
  if (date.rest !== "") return timeOf(date, offset, modern);
  if (offset === undefined) return undefined;
  return {
    micros: (date.ms + (date.endOfDay ? endOfDay : 0)) * 1000 - offset,
    offsetMicros: offset,
    split: "",
  };
}

function isoTime(
  text: string,
  offset?: number,
  endOfDay = DAY - 1000,
  modern = false,
): Instant | undefined {
  const read = isoTimeWithOffset(text, offset, endOfDay, modern);
  return read === undefined ? undefined : { micros: read.micros, split: read.split };
}

/** `parse_time(s, now)`: malformed text has no reset; an exhausted scope then stays exhausted. */
export function parseTime(value: YamlValue | undefined, now: Now): number | undefined {
  if (value === undefined || value === null) return undefined;
  const read = isoTime(strip(yamlSpelling(value)), now.offsetMinutes * MINUTE * 1000);
  return read === undefined ? undefined : read.micros / 1000;
}

/** `parse_time(s, now)` with the resolved UTC offset in microseconds (including seconds/fractions). */
export function parseTimeWithOffset(
  value: YamlValue | undefined,
  now: Now,
): { readonly ms: number; readonly offsetMicros: number } | undefined {
  if (value === undefined || value === null) return undefined;
  const read = isoTimeWithOffset(strip(yamlSpelling(value)), now.offsetMinutes * MINUTE * 1000);
  return read === undefined
    ? undefined
    : { ms: read.micros / 1000, offsetMicros: read.offsetMicros };
}

/**
 * The one reader of approval dates. They need an explicit offset and no surrounding whitespace.
 * Text no supported Python reads gives undefined, which must never grant.
 */
export function approvalInstant(value: YamlValue | undefined): Instant | undefined {
  return typeof value === "string" && strip(value) === value ? isoTime(value) : undefined;
}

/** Include uncommon hour-24 spellings for comparison without widening the other readers. */
export function modernApproval(value: string): boolean {
  return isoTime(value, undefined, undefined, true) !== undefined;
}

export function approvalExpiry(value: YamlValue | undefined): number | undefined {
  const read = approvalInstant(value);
  return read === undefined ? undefined : read.micros / 1000;
}

/** `_ts` of a text: UTC when it names no offset, and midnight for a bare date. */
export function utcInstant(text: string): Instant | undefined {
  return isoTime(text, 0, 0);
}

/**
 * A week date as the calendar date of the same day, with the rest of the text after a `T` and an
 * offset fraction of at most six digits after a point.
 */
export function calendarText(text: string): string {
  const date = WEEK.test(text) ? datePart(text) : undefined;
  if (date === undefined) return text;
  const time = date.rest.slice(1).replace(OFFSET_FRACTION, "$1.$2");
  return `${new Date(date.ms).toISOString().slice(0, 10)}T${time}`;
}

/** `_sampled_windows(scope)`: the mapping entries of `scope.windows`. */
function sampledWindows(scope: YamlMap): YamlMap[] {
  const windows = scope.get("windows");
  return Array.isArray(windows)
    ? windows.filter((item): item is YamlMap => item instanceof Map)
    : [];
}

/** `_scope_exhausted_until(scope, now)`. */
function exhaustedUntil(scope: YamlMap, now: Now, read: typeof parseTime): number | undefined {
  const windows = sampledWindows(scope).filter((window) => window.get("status") === "exhausted");
  const resets = windows.map((window) => read(window.get("resets_at"), now));
  if (resets.includes(undefined)) return undefined;
  const lockSource = scope.get("exhausted_until");
  const lock = read(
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
  return scopeStateWithReader(scope, now, parseTime);
}

export function scopeStateWithReader(scope: YamlMap, now: Now, read: typeof parseTime): ScopeState {
  const raw = scope.has("status") ? scope.get("status") : "ok";
  const status = typeof raw === "string" ? raw : "";
  if (status !== "exhausted") return { status, expired: false };
  const until = exhaustedUntil(scope, now, read);
  if (until === undefined || until > now.ms) return { status, expired: false };
  const low = sampledWindows(scope).some((window) => {
    if (window.get("status") !== "low") return false;
    const reset = read(window.get("resets_at"), now);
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
  locks.forEach((value, key) => {
    if (keys.has(norm(key))) matches.push(parseTime(value, now));
  });
  if (matches.length === 0) return undefined;
  let until: number | undefined;
  for (const at of matches) if (at !== undefined && (until === undefined || at > until)) until = at;
  return { until, expired: until === undefined || until <= now.ms };
}
