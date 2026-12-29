import { floatRepr } from "../commands/landing/forge/py-json.ts";
import { pythonRegex } from "../parity/regex.ts";
import { parseInstant } from "../supervision/text.ts";

const WEEK_DATE = pythonRegex(String.raw`^([0-9]{4})(-?)W([0-9]{2})`);
const LEADING_DIGITS = pythonRegex(String.raw`^[0-9]+`);
const OFFSET_FRACTION = pythonRegex(String.raw`([+-][0-9:]+)[.,]([0-9]+)\Z`);

/** Whether the week is followed by a weekday or directly by a date-time separator. */
function weekdayLength(tail: string, extended: boolean): number {
  if (extended) return tail.startsWith("-") && !LEADING_DIGITS.test(tail.slice(2)) ? 2 : 0;
  const digits = LEADING_DIGITS.exec(tail)?.[0].length ?? 0;
  return digits < 2 ? digits : 1 - (digits % 2);
}

/** Converts ISO week dates to the calendar-date spelling consumed by the instant reader. */
function calendarDate(value: string): string | undefined {
  const week = WEEK_DATE.exec(value);
  if (week === null) return value;
  const rest = value.slice(week[0].length);
  const width = weekdayLength(rest, week[2] === "-");
  const day = width === 0 ? 1 : Number(rest[width - 1]);
  const [year, number] = [Number(week[1]), Number(week[3])];
  if (width > 0 && !LEADING_DIGITS.test(rest.slice(width - 1, width))) return undefined;
  if (year === 0 || number < 1 || number > 53 || day < 1 || day > 7) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(year, 0, 4);
  const monday = 4 - ((date.getUTCDay() + 6) % 7) + (number - 1) * 7;
  date.setUTCDate(monday + 3);
  if (date.getUTCFullYear() !== year) return undefined;
  date.setUTCDate(date.getUTCDate() + day - 4);
  if (date.getUTCFullYear() > 9999) return undefined;
  const suffix = Array.from(rest.slice(width));
  if (suffix.length === 1) return undefined;
  const clock = suffix
    .slice(1)
    .join("")
    .replace(
      OFFSET_FRACTION,
      (_, zone: string, fraction: string) => `${zone}.${fraction.slice(0, 6)}`,
    );
  const tail = clock === "" ? "" : "T" + clock;
  return date.toISOString().slice(0, 10) + tail;
}

function textStamp(value: string): number | undefined {
  if (value.startsWith("0000")) return undefined;
  const date = calendarDate(value.replaceAll("Z", "+00:00"));
  return date === undefined ? undefined : parseInstant(date)?.micros;
}

/** `_ts` in microseconds, UTC for a date with no offset. */
export function stampOf(value: unknown, decimal = false): number | undefined {
  if (typeof value === "string") return textStamp(value);
  // The ledger parser wraps JSON floats, and YAML can mark integral decimal spellings.
  if (typeof value === "object" && value !== null && Object.hasOwn(value, "\u0000float")) {
    const floating = (value as Record<string, unknown>)["\u0000float"];
    return typeof floating === "number" ? textStamp(floatRepr(floating)) : undefined;
  }
  if (typeof value !== "number") return undefined;
  return textStamp(decimal || !Number.isInteger(value) ? floatRepr(value) : String(value));
}
