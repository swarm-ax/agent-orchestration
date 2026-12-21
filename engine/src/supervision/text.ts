// Python text helpers the tick output depends on: json.dumps keys, shlex.quote, _shown and
// datetime.fromisoformat as `_ts` reads it.
import { pythonRegex } from "../parity/regex.ts";

/** `core.CAP`: blocks, owners and IDs shown without `--full`. */
export const CAP = 10;
/** `core.PLAN_LINE_MAX`: the longest `action:` line. */
export const PLAN_LINE_MAX = 350;

// Python 3.11+ `datetime.fromisoformat` without week dates: basic or extended date and time,
// any non-digit separator, fractions cut to microseconds, 24:00, and offsets under 24 hours.
const isoPattern = pythonRegex(
  String.raw`^([0-9]{4})(-?)([0-9]{2})\2([0-9]{2})(?:[^0-9]([0-9]{2})(?:(:?)([0-9]{2})(?:\6([0-9]{2})(?:[.,]([0-9]*))?)?)?\s?(Z|([+-])([0-9]{2})(?:(:?)([0-9]{2})(?:\13([0-9]{2})(?:\.([0-9]{1,6}))?)?)?)?)?\Z`,
);
const shellSafe = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);
const DAY_MICROS = 86_400_000_000;

export interface Instant {
  /** Microseconds since the epoch. */
  micros: number;
  /** Python `isoformat()` of the parsed value. */
  iso: string;
  /** The value names its offset, as `_ts(..., require_offset=True)` requires. */
  offset: boolean;
}

const two = (value: number) => String(value).padStart(2, "0");

function zoneText(offset: number): string {
  const [whole, rest] = [Math.floor(Math.abs(offset) / 1e6), Math.abs(offset) % 1e6];
  const text = `${offset < 0 ? "-" : "+"}${two(Math.floor(whole / 3600))}:${two(Math.floor(whole / 60) % 60)}`;
  if (rest > 0) return `${text}:${two(whole % 60)}.${String(rest).padStart(6, "0")}`;
  return whole % 60 > 0 ? `${text}:${two(whole % 60)}` : text;
}

/** `_ts({"ts": value})`: Z means UTC and a naive value is read as UTC; unparsable gives undefined. */
export function parseInstant(value: unknown): Instant | undefined {
  const match = typeof value === "string" ? isoPattern.exec(value) : null;
  if (match === null) return undefined;
  const part = (index: number) => Number(match[index] ?? 0);
  const micro = (index: number) => Number((match[index] ?? "").slice(0, 6).padEnd(6, "0"));
  const [month, day, hour, minute, second, fraction] = [
    part(3),
    part(4),
    part(5),
    part(7),
    part(8),
    micro(9),
  ];
  const date = new Date(0);
  date.setUTCFullYear(part(1), month - 1, day);
  const moved = date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day;
  const midnight = hour === 24 && minute + second + fraction === 0;
  if (moved || (hour > 23 && !midnight) || minute > 59 || second > 59) return undefined;
  date.setUTCHours(hour, minute, second);
  const sign = match[11] === "-" ? -1 : 1;
  const offset = sign * (((part(12) * 60 + part(14)) * 60 + part(15)) * 1e6 + micro(16));
  if (Math.abs(offset) >= DAY_MICROS) return undefined;
  const tail = fraction === 0 ? "" : "." + String(fraction).padStart(6, "0");
  const iso = date.toISOString().slice(0, 19) + tail + zoneText(offset);
  return {
    micros: date.getTime() * 1000 + fraction - offset,
    iso,
    offset: match[10] !== undefined,
  };
}

/** Python `json.dumps` of a flat list of strings, null or nested string lists (ASCII escapes). */
export function pyDumps(value: unknown): string {
  const text = Array.isArray(value)
    ? `[${value.map((entry) => pyDumps(entry)).join(", ")}]`
    : JSON.stringify(value);
  let ascii = "";
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    ascii += code < 0x80 ? text[index] : "\\u" + code.toString(16).padStart(4, "0");
  }
  return ascii;
}

export function shellQuote(value: string): string {
  if (value === "") return "''";
  return shellSafe.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** `core._shown`: at most `limit` code points, ending in an ellipsis when cut. */
export function shown(value: string, limit: number): string {
  const points = Array.from(value);
  return points.length <= limit ? value : points.slice(0, limit - 1).join("") + "…";
}

/** An own property of a parsed map, never an Object.prototype member. */
export const own = <T>(map: Readonly<Record<string, T>> | undefined, key: string): T | undefined =>
  map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;

export function append<K, V>(map: Map<K, V[]>, key: K, values: readonly V[]): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [...values]);
  else list.push(...values);
}

/** Python truthiness of an optional string. */
export const filled = (value: string | null | undefined): value is string =>
  value !== undefined && value !== null && value !== "";

export const width = (value: string): number => Array.from(value).length;

export const more = (count: number): string => `… ${count} more (rerun with --full)`;
