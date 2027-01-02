import { spawnSync } from "node:child_process";

import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant } from "../../supervision/text.ts";
import { deferNow } from "../shared/result.ts";

const calendarDate = pythonRegex(String.raw`^([0-9]{4})(-?)([0-9]{2})\2([0-9]{2})`);
const weekDate = pythonRegex(String.raw`^([0-9]{4})(-?)W([0-9]{2})`);
const digitRun = pythonRegex(String.raw`^[0-9]+`);
const dateOnly = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const clockTime = pythonRegex(
  String.raw`^([0-9]{2})(?:(:?)([0-9]{2})(?:\2([0-9]{2})(?:[.,]([0-9]+))?)?)?\Z`,
);
const clockWithSeparator = pythonRegex(String.raw`^[0-9:]*(?![Z+-])[\x00-\x7f]\Z`);
const offsetTail = pythonRegex(String.raw`([+-][0-9:.,]+)\Z`);
const monthDayTime = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\Z`,
);
const DAY_MS = 86_400_000;
const SECOND_US = 1_000_000;

const pad = (n: number): string => String(n).padStart(2, "0");
const micros = (text: string): number => Number(text.slice(0, 6).padEnd(6, "0"));
const fractionText = (fraction: number): string =>
  fraction === 0 ? "" : "." + String(fraction).padStart(6, "0");

export type ProductionTime = {
  micros: bigint;
  iso: string;
  seconds: string;
  offset: boolean;
  offsetMicros: number;
};
type Env = Readonly<Record<string, string | undefined>>;

function firstWeek(year: number): number {
  const fourth = new Date(0);
  fourth.setUTCFullYear(year, 0, 4);
  return fourth.getTime() - ((fourth.getUTCDay() + 6) % 7) * DAY_MS;
}

function weekCalendar(year: number, week: number, day: number): string | undefined {
  const first = firstWeek(year);
  const monday = first + (week - 1) * 7 * DAY_MS;
  if (year === 0 || monday < first || monday >= firstWeek(year + 1) || day < 1 || day > 7)
    return undefined;
  const date = new Date(monday + (day - 1) * DAY_MS);
  if (date.getUTCFullYear() > 9999) return undefined;
  return date.toISOString().slice(0, 10);
}

/** fromisoformat locates the separator before validating the weekday or parsing the time. */
function weekDayLength(tail: string, extended: boolean): number {
  const digits = digitRun.exec(tail.slice(extended ? 1 : 0))?.[0]?.length ?? 0;
  if (extended) return tail.startsWith("-") && digits === 1 ? 2 : 0;
  return digits === 1 || (digits >= 4 && digits % 2 === 0) ? 1 : 0;
}

function splitDate(raw: string): { date: string; time: string } | undefined {
  const calendar = calendarDate.exec(raw);
  const week = calendar === null ? weekDate.exec(raw) : null;
  if (calendar === null && week === null) return undefined;
  const prefix = calendar?.[0] ?? week?.[0] ?? "";
  const tail = raw.slice(prefix.length);
  const dayLength = week === null ? 0 : weekDayLength(tail, week[2] === "-");
  const day = dayLength === 0 ? 1 : Number(tail.charAt(dayLength - 1));
  const date =
    calendar === null
      ? weekCalendar(Number(week?.[1]), Number(week?.[3]), day)
      : `${calendar[1]}-${calendar[3]}-${calendar[4]}`;
  if (date === undefined || date.startsWith("0000")) return undefined;
  return { date, time: tail.slice(dayLength) };
}

function parseOffset(raw: string): number | undefined {
  const match = clockTime.exec(raw.slice(1));
  if (match === null) return undefined;
  const [, hour, , minute = "0", second = "0", fraction = ""] = match;
  const seconds = Number(hour) * 3600 + Number(minute) * 60 + Number(second);
  if (seconds >= 86_400) return undefined;
  // CPython normalizes overflowing minutes/seconds and drops fractions of a zero-second offset.
  if (seconds === 0) return 0;
  return (raw.startsWith("-") ? -1 : 1) * (seconds * SECOND_US + micros(fraction));
}

function zoneText(value: number): string {
  const absolute = Math.abs(value);
  const seconds = Math.floor(absolute / SECOND_US);
  const fractional = absolute % SECOND_US;
  const zone = `${value < 0 ? "-" : "+"}${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}`;
  return seconds % 60 === 0 && fractional === 0
    ? zone
    : `${zone}:${pad(seconds % 60)}${fractionText(fractional)}`;
}

function parseClock(raw: string, hasZone: boolean): { hms: string; fraction: number } | undefined {
  // The time reader consumes one separator byte before finding the offset.
  const shorter = hasZone && clockWithSeparator.test(raw) ? raw.slice(0, -1) : "";
  const match = clockTime.exec(raw) ?? clockTime.exec(shorter);
  if (match === null) return undefined;
  const [, hour = "", , minute = "00", second = "00", fraction = ""] = match;
  const subsecond = micros(fraction);
  if (hour > "24" || minute > "59" || second > "59") return undefined;
  if (hour === "24" && (minute !== "00" || second !== "00" || subsecond !== 0)) return undefined;
  return { hms: `${hour}:${minute}:${second}`, fraction: subsecond };
}

function timePart(raw: string, time: string, hasDefault: boolean, endOfDay: boolean): string {
  if (time === "") return endOfDay && dateOnly.test(raw) && hasDefault ? "23:59:59" : "00:00:00";
  return time.slice((time.codePointAt(0) ?? 0) > 0xffff ? 2 : 1);
}

export function instant(
  raw: string,
  defaultOffset?: () => number,
  endOfDay = true,
  allowHour24 = false,
): ProductionTime | undefined {
  const parts = splitDate(raw);
  if (parts === undefined) return undefined;
  const { date, time } = parts;
  const rest = timePart(raw, time, defaultOffset !== undefined, endOfDay);
  const rawZone = offsetTail.exec(rest)?.[0] ?? "";
  const clock = parseClock(rest.slice(0, rest.length - rawZone.length), rawZone !== "");
  if (clock === undefined) return undefined;
  const calendar = `${date}T${clock.hms}`;
  const whole = parseInstant(calendar);
  if (whole === undefined || whole.iso.startsWith("+")) return undefined;
  const offset = rawZone === "" ? defaultOffset?.() : parseOffset(rawZone);
  if (offset === undefined) return undefined;
  // Supported Python versions disagree about rolling 24:00 forward to the next day.
  if (clock.hms === "24:00:00" && !allowHour24)
    return deferNow("an hour 24 timestamp needs Python");
  const zone = zoneText(offset);
  const rolled = clock.hms === "24:00:00" ? whole.iso.slice(0, 19) : calendar;
  return {
    iso: rolled + fractionText(clock.fraction) + zone,
    seconds: rolled + zone,
    micros: BigInt(whole.micros) + BigInt(clock.fraction - offset),
    offsetMicros: offset,
    offset: rawZone !== "",
  };
}

/** Observation timestamps use _ts: no stripping, and Z is replaced throughout. */
export function timestamp(raw: string): ProductionTime | undefined {
  return instant(raw.replaceAll("Z", "+00:00"));
}

/** `_ts(entry, require_offset=True)` in exact epoch microseconds without deferring. */
export function isoMicros(raw: unknown): bigint | null {
  if (typeof raw !== "string") return null;
  return instant(raw.replaceAll("Z", "+00:00"), undefined, true, true)?.micros ?? null;
}

/** Read the local clock with the caller's TZ, including POSIX rules and absolute zone files. */
function localOffset(at: Date, env: Env): number {
  // uutils date ignores a custom zone directory that Python's tzset honors.
  if ((env.TZDIR ?? "") !== "") return deferNow("prod-check local clock needs Python for TZDIR");
  const seconds = Math.floor(at.getTime() / 1000);
  const format = "+%Y-%m-%dT%H:%M:%S";
  const args =
    process.platform === "darwin" ? ["-r", String(seconds), format] : ["-d", `@${seconds}`, format];
  const result = spawnSync("/bin/date", args, {
    encoding: "utf8",
    env: { TZ: env.TZ, LC_ALL: "C" },
    timeout: 1000,
  });
  const civil = result.status === 0 ? result.stdout.trim() : "";
  if (!monthDayTime.test(civil)) return deferNow("cannot read prod-check local clock");
  const local = Date.parse(civil + "Z");
  const offset = (local - seconds * 1000) * 1000;
  if (!Number.isInteger(offset) || Math.abs(offset) >= DAY_MS * 1000)
    return deferNow("cannot read prod-check local clock");
  return offset;
}

/** --now attaches the fixed offset of the current local clock to a naive time. */
export function explicitTime(raw: string, at: Date, env: Env): ProductionTime | undefined {
  const text = strip(raw);
  const normalized = text.endsWith("Z") ? text.slice(0, -1) + "+00:00" : text;
  return instant(normalized, () => localOffset(at, env));
}

export function wallTime(at: Date, env: Env): ProductionTime {
  const offset = localOffset(at, env);
  const local = new Date(at.getTime() + offset / 1000).toISOString();
  const zone = zoneText(offset);
  const fraction = fractionText(at.getUTCMilliseconds() * 1000);
  return {
    iso: local.slice(0, 19) + fraction + zone,
    seconds: local.slice(0, 19) + zone,
    micros: BigInt(at.getTime()) * 1000n,
    offsetMicros: offset,
    offset: false,
  };
}
