import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant, type Instant } from "../../supervision/text.ts";
import { localStamp } from "../ledger/clock.ts";
import { deferNow } from "../shared/result.ts";

const calendarDate = pythonRegex(String.raw`^([0-9]{4})(-?)([0-9]{2})\2([0-9]{2})`);
const weekDate = pythonRegex(String.raw`^([0-9]{4})(-?)W([0-9]{2})(?:\2([1-7]))?`);
// Python's ISO week parser selects a date boundary heuristically for digit separators.
const ambiguousWeek = pythonRegex(
  String.raw`^[0-9]{4}(?:-W[0-9]{2}(?:[0-9]|-[0-9]{2}|-[1-7][0-9])|W[0-9]{2}[0-9]{2})`,
);
const dateOnly = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const clockTime = pythonRegex(
  String.raw`^([0-9]{2})(?:(:?)([0-9]{2})(?:\2([0-9]{2})(?:[.,]([0-9]+))?)?)?\Z`,
);
const offsetTail = pythonRegex(String.raw`([+-][0-9:.,]+)\Z`);
const offsetTime = pythonRegex(
  String.raw`^([+-])([0-9]{2})(?:(:?)([0-9]{2})(?:\3([0-9]{2})(?:[.,]([0-9]+))?)?)?\Z`,
);
const trailingTimeSeparator = pythonRegex(String.raw`[ \t:.,]\Z`);
const DAY_MS = 86_400_000;

const pad = (n: number): string => String(n).padStart(2, "0");
const micros = (text: string): number => Number(text.slice(0, 6).padEnd(6, "0"));

function firstWeek(year: number): number {
  const fourth = new Date(0);
  fourth.setUTCFullYear(year, 0, 4);
  return fourth.getTime() - ((fourth.getUTCDay() + 6) % 7) * DAY_MS;
}

function weekCalendar(year: number, week: number, day: number): string | undefined {
  const first = firstWeek(year);
  const monday = first + (week - 1) * 7 * DAY_MS;
  if (year === 0 || monday < first || monday >= firstWeek(year + 1)) return undefined;
  const date = new Date(monday + (day - 1) * DAY_MS);
  if (date.getUTCFullYear() > 9999) return undefined;
  return date.toISOString().slice(0, 10);
}

function splitDate(raw: string): { date: string; time: string | undefined } | undefined {
  if (ambiguousWeek.test(raw)) return deferNow("ISO week date");
  const calendar = calendarDate.exec(raw);
  const week = calendar === null ? weekDate.exec(raw) : null;
  const prefix = calendar?.[0] ?? week?.[0];
  if (prefix === undefined || raw.startsWith("0000")) return undefined;
  const date =
    calendar === null
      ? weekCalendar(Number(week?.[1]), Number(week?.[3]), Number(week?.[4] ?? 1))
      : `${calendar[1]}-${calendar[3]}-${calendar[4]}`;
  if (date === undefined || raw.length === prefix.length + 1) return undefined;
  return { date, time: raw.length === prefix.length ? undefined : raw.slice(prefix.length + 1) };
}

type Offset = { minutes: number; hasSeconds: boolean };

function parseOffset(raw: string): Offset | undefined {
  const match = offsetTime.exec(raw);
  if (match === null) return undefined;
  const [, sign, hour, , minute = "0", second = "0", fraction = ""] = match;
  const seconds = Number(hour) * 3600 + Number(minute) * 60 + Number(second);
  const subsecond = micros(fraction);
  if (seconds >= 86_400) return undefined;
  // CPython normalizes overflowing minutes/seconds and treats a zero whole-second offset as UTC.
  return {
    minutes: (sign === "-" ? -1 : 1) * (seconds / 60),
    hasSeconds: seconds % 60 !== 0 || (seconds !== 0 && subsecond !== 0),
  };
}

function parseClock(raw: string, zone: string): { hms: string; fraction: number } | undefined {
  const time = zone === "" ? raw : raw.replace(trailingTimeSeparator, "");
  const match = clockTime.exec(time);
  if (match === null) return undefined;
  const [, hour = "", , minute = "00", second = "00", fraction = ""] = match;
  const subsecond = micros(fraction);
  if (hour > "24" || minute > "59" || second > "59") return undefined;
  if (hour === "24" && (minute !== "00" || second !== "00" || subsecond !== 0)) return undefined;
  return { hms: `${hour}:${minute}:${second}`, fraction: subsecond };
}

function instant(raw: string, defaultZone?: string): Instant | undefined {
  const parts = splitDate(raw);
  if (parts === undefined) return undefined;
  const { date, time } = parts;
  const rest = time ?? (dateOnly.test(raw) && defaultZone !== undefined ? "23:59:59" : "00:00:00");
  const rawZone = offsetTail.exec(rest)?.[0] ?? "";
  const clock = parseClock(rest.slice(0, rest.length - rawZone.length), rawZone);
  const zone = rawZone === "" ? defaultZone : rawZone;
  if (zone === undefined) return undefined;
  const offset = parseOffset(zone);
  if (clock === undefined || offset === undefined) return undefined;
  const whole = parseInstant(`${date}T${clock.hms}`);
  if (whole === undefined) return undefined;
  // The interpretation of 24:00 differs between the supported Python versions.
  if (clock.hms === "24:00:00") return deferNow("an hour 24 timestamp needs Python");
  // The decision text and shared gate writer take a fixed-width ±HH:MM suffix.
  if (offset.hasSeconds) return deferNow("UTC offset with seconds");
  const abs = Math.abs(offset.minutes);
  const isoZone = `${offset.minutes < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  // Whole seconds are exact throughout datetime's range: 1,000,000 is divisible by 64.
  // Keep distant instants only if the final addition preserves every fractional digit.
  const shifted = (whole.micros / 1000 - offset.minutes * 60_000) * 1000;
  const value = shifted + clock.fraction;
  if (value - shifted !== clock.fraction)
    return deferNow("prod-check timestamp outside microsecond range");
  const fraction = clock.fraction === 0 ? "" : "." + String(clock.fraction).padStart(6, "0");
  return {
    iso: `${date}T${clock.hms}${fraction}${isoZone}`,
    micros: value,
    offset: rawZone !== "",
  };
}

/** Observation timestamps use _ts: no stripping, and Z is replaced throughout. */
export function timestamp(raw: string): Instant | undefined {
  return instant(raw.replaceAll("Z", "+00:00"));
}

/** --now uses parse_time and attaches the fixed offset of the current local clock. */
export function explicitTime(raw: string, at: Date): Instant | undefined {
  const text = strip(raw);
  const normalized = text.endsWith("Z") ? text.slice(0, -1) + "+00:00" : text;
  return instant(normalized, localStamp(at).slice(-6));
}
