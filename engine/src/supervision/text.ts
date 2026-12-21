// Python text helpers the tick output depends on: json.dumps keys, shlex.quote, _shown and
// datetime.fromisoformat for the offset timestamps snapshot validation accepts.
import { pythonRegex } from "../parity/regex.ts";

/** `core.CAP`: blocks, owners and IDs shown without `--full`. */
export const CAP = 10;
/** `core.PLAN_LINE_MAX`: the longest `action:` line. */
export const PLAN_LINE_MAX = 350;

const isoPattern = pythonRegex(
  String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:[.,]([0-9]{1,6}))?)?)?(Z|[+-][0-9]{2}:[0-9]{2})?\Z`,
);
const shellSafe = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);

export interface Instant {
  /** Microseconds since the epoch. */
  micros: number;
  /** Python `isoformat()` of the parsed value. */
  iso: string;
}

const two = (value: number) => String(value).padStart(2, "0");

/** `_ts({"ts": value})`: Z means UTC and a naive value is read as UTC; unparsable gives undefined. */
export function parseInstant(value: unknown): Instant | undefined {
  if (typeof value !== "string") return undefined;
  const match = isoPattern.exec(value);
  if (match === null) return undefined;
  const part = (index: number) => Number(match[index] ?? 0);
  const [day, hour, minute, second] = [part(3), part(4), part(5), part(6)];
  const fraction = Number((match[7] ?? "").padEnd(6, "0"));
  const zone = match[8] ?? "Z";
  const sign = zone.startsWith("-") ? -1 : 1;
  const offset =
    zone === "Z" ? 0 : sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6)));
  const local = Date.UTC(part(1), part(2) - 1, day, hour, minute, second);
  const date = new Date(local);
  const moved = date.getUTCMonth() !== part(2) - 1 || date.getUTCDate() !== day;
  if (moved || hour > 23 || minute > 59 || second > 59) return undefined;
  const micros = (local - offset * 60_000) * 1000 + fraction;
  const clock = `${two(hour)}:${two(minute)}:${two(second)}`;
  const tail = fraction ? "." + String(fraction).padStart(6, "0") : "";
  const absolute = Math.abs(offset);
  const zoneText = `${offset < 0 ? "-" : "+"}${two(Math.floor(absolute / 60))}:${two(absolute % 60)}`;
  return { micros, iso: `${value.slice(0, 10)}T${clock}${tail}${zoneText}` };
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

/** Python truthiness of an optional string. */
export const filled = (value: string | null | undefined): value is string =>
  value !== undefined && value !== null && value !== "";

export const width = (value: string): number => Array.from(value).length;

export const more = (count: number): string => `… ${count} more (rerun with --full)`;
