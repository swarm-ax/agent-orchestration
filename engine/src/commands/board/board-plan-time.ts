import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";

const CALENDAR = pythonRegex(String.raw`^([0-9]{4})(-?)([0-9]{2})\2([0-9]{2})`);
const WEEK = pythonRegex(String.raw`^([0-9]{4})(-?)W([0-9]{2})`);
const DIGITS = pythonRegex(String.raw`^[0-9]+`);
const CLOCK = pythonRegex(
  String.raw`^([0-9]{2})(?:(:?)([0-9]{2})(?:\2([0-9]{2})(?:[.,]([0-9]+))?)?)?\Z`,
);
const ZONE = pythonRegex(String.raw`([+-])(.*)\Z`);
const DAY_MS = 86_400_000;

function weekOne(year: number): number {
  const jan4 = new Date(0);
  jan4.setUTCFullYear(year, 0, 4);
  return jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * DAY_MS;
}

/** The weekday is optional and defaults to Monday. A digit may also be a time separator. */
function weekDate(value: string, match: RegExpExecArray): [string, number] | undefined {
  const year = Number(match[1]);
  const week = Number(match[3]);
  let end = match[0].length;
  const extended = match[2] === "-";
  const at = end + Number(extended);
  const digits = DIGITS.exec(value.slice(at))?.[0].length ?? 0;
  // The basic form can have a digit separator after a weekday. A time starts
  // with two, four or six digits, so parity tells whether a weekday precedes it.
  const weekdayWritten = extended
    ? value[end] === "-" && digits === 1
    : digits === 1 || (digits > 0 && digits % 2 === 0);
  const weekday = weekdayWritten ? Number(value[at]) : 1;
  if (weekdayWritten) end = at + 1;
  if (weekday < 1 || weekday > 7 || year === 0 || week === 0) return undefined;
  const first = weekOne(year) + (week - 1) * 7 * DAY_MS;
  if (first >= weekOne(year + 1)) return undefined;
  const date = new Date(first + (weekday - 1) * DAY_MS);
  if (date.getUTCFullYear() > 9999) return undefined;
  return [date.toISOString().slice(0, 10), end];
}

/** Parse offset components as a timedelta, including seconds and comma fractions. */
function offsetMicros(sign: string, raw: string): number | undefined {
  const match = CLOCK.exec(raw);
  if (match === null) return undefined;
  const whole = Number(match[1]) * 3600 + Number(match[3] ?? 0) * 60 + Number(match[4] ?? 0);
  // fromisoformat treats a zero whole-second offset as UTC, even with a fraction.
  if (whole === 0) return 0;
  const offset = whole * 1e6 + micros(match[5]);
  return offset >= DAY_MS * 1000 ? undefined : sign === "-" ? -offset : offset;
}

const micros = (fraction = ""): number => Number(fraction.slice(0, 6).padEnd(6, "0"));

function readTime(date: string, raw: string): number | undefined {
  const zone = ZONE.exec(raw);
  const adjusted = zone === null ? 0 : offsetMicros(zone[1] ?? "", zone[2] ?? "");
  if (adjusted === undefined) return undefined;
  const local = raw.slice(0, zone?.index ?? raw.length);
  const time = CLOCK.exec(local);
  if (time === null) {
    // Rare timestamp forms whose acceptance depends on the Python minor version.
    if (zone !== null) deferNow("timestamp form needs Python");
    return undefined;
  }
  if (time[1] === "24") deferNow("timestamp form needs Python");
  const at = parseInstant(`${date}T${time[1]}:${time[3] ?? "00"}:${time[4] ?? "00"}`);
  return at === undefined ? undefined : at.micros / 1e6 + (micros(time[5]) - adjusted) / 1e6;
}

function calendarDay(value: string) {
  const calendar = CALENDAR.exec(value);
  const week = WEEK.exec(value);
  return calendar !== null
    ? ([`${calendar[1]}-${calendar[3]}-${calendar[4]}`, calendar[0].length] as const)
    : week === null
      ? undefined
      : weekDate(value, week);
}

/** The local calendar date of a parsed timestamp, without shifting it to UTC. */
export function localDay(stamp: string): string {
  return (
    calendarDay(stamp.replaceAll("Z", "+00:00"))?.[0] ?? deferNow("timestamp form needs Python")
  );
}

/** Epoch seconds for the calendar and ISO-week forms of _ts (naive means UTC). */
export function seconds(stamp: string): number | undefined {
  if (stamp.startsWith("0000")) return undefined;
  const value = stamp.replaceAll("Z", "+00:00");
  const date = calendarDay(value);
  if (date === undefined) return undefined;
  const [day, end] = date;
  if (value.length === end) {
    const at = parseInstant(day);
    return at === undefined ? undefined : at.micros / 1e6;
  }
  const separator = value.codePointAt(end) ?? 0;
  return readTime(day, value.slice(end + (separator > 0xffff ? 2 : 1)));
}
