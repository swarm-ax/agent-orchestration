import { pythonRegex } from "../../parity/regex.ts";

const NAME = "(?:[A-Za-z]{3,}|<[A-Za-z0-9+-]{3,}>)";
const OFFSET = "([+-]?[0-9]{1,2}(?::[0-9]{1,2}){0,2})";
const RULE = "M([0-9]{1,2})[.]([1-5])[.]([0-6])(?:/([+-]?[0-9]{1,3}(?::[0-9]{1,2}){0,2}))?";
const BARE_DST = pythonRegex(`^${NAME}${OFFSET}${NAME}${OFFSET}?\\Z`);
const ZONE = pythonRegex(`^${NAME}${OFFSET}(?:${NAME}${OFFSET}?,${RULE},${RULE})?\\Z`);

/** A DST name and no rules: libc takes the changes from the host's `posixrules`. */
export const isBareDst = (zone: string): boolean => BARE_DST.test(zone);

function clock(text: string, maxHours: number): number | undefined {
  const [hours = 0, minutes = 0, seconds = 0] = text
    .replace("-", "")
    .replace("+", "")
    .split(":")
    .map(Number);
  if (hours > maxHours || minutes > 59 || seconds > 59) return undefined;
  const size = hours * 3600 + minutes * 60 + seconds;
  return text.startsWith("-") ? -size : size;
}

type Rule = { month: number; week: number; weekday: number; time: number };

function rule(fields: readonly (string | undefined)[]): Rule | undefined {
  const [month = 0, week = 0, weekday = 0] = fields.slice(0, 3).map(Number);
  const time = clock(fields[3] ?? "2", 167);
  if (month < 1 || month > 12 || time === undefined) return undefined;
  return { month, week, weekday, time };
}

/** Local seconds since the epoch at which a rule fires. Week 5 is the last one of the month. */
function fires({ month, week, weekday, time }: Rule, year: number): number {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  let day = 1 + ((weekday - first + 7) % 7) + (week - 1) * 7;
  if (day > days) day -= 7;
  return Date.UTC(year, month - 1, day) / 1000 + time;
}

/**
 * Seconds east of UTC for a POSIX TZ string, else undefined. Like libc, DST without rules uses the
 * US ones. Where glibc finds a `posixrules` file it shifts those changes by some hours, which is
 * not reproduced: the offset can differ from Python's for that long, twice a year.
 */
export function posixOffset(zone: string, seconds: number): number | undefined {
  const match = ZONE.exec(BARE_DST.test(zone) ? zone + ",M3.2.0,M11.1.0" : zone);
  if (match === null) return undefined;
  const west = clock(match[1] ?? "", 24);
  if (west === undefined) return undefined;
  const standard = 0 - west;
  if (match[3] === undefined) return standard;
  const westDst = match[2] === undefined ? west - 3600 : clock(match[2], 24);
  const start = rule(match.slice(3, 7));
  const end = rule(match.slice(7, 11));
  if (westDst === undefined || start === undefined || end === undefined) return undefined;
  const daylight = 0 - westDst;
  // The latest change decides. A neighbouring year can own it, as in the southern hemisphere.
  const year = new Date(seconds * 1000).getUTCFullYear();
  let latest = -Infinity;
  let offset = standard;
  for (const near of [year - 1, year, year + 1])
    for (const [at, next] of [
      [fires(start, near) - standard, daylight],
      [fires(end, near) - daylight, standard],
    ] as const)
      if (at <= seconds && at >= latest) {
        latest = at;
        offset = next;
      }
  return offset;
}
