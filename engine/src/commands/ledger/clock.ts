import { pythonRegex } from "../../parity/regex.ts";
import type { Now } from "../../reviewer-selection/quota.ts";
import { deferNow } from "../shared/result.ts";

const ISO = pythonRegex(
  String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(Z|[+-][0-9]{2}:[0-9]{2})\Z`,
);
const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

function stamp(fields: readonly number[], offset: number): string {
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = fields;
  const zone = `${offset < 0 ? "-" : "+"}${pad(Math.trunc(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}${zone}`;
}

/**
 * `datetime.isoformat(timespec="seconds")` of an explicit `--now`. The oracle silently falls back
 * to the wall clock for any text it cannot parse, so only the strict `...THH:MM:SS(Z|±HH:MM)` form
 * is decided here; dates, naive times, fractions and out-of-range fields defer.
 */
export function flagStamp(text: string): string {
  const match = ISO.exec(text);
  if (match === null) return deferNow("--now needs argparse");
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = match
    .slice(1, 7)
    .map(Number);
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  const real =
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day;
  const zone = match[7] ?? "Z";
  const offset = zone === "Z" ? 0 : Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6));
  if (
    !real ||
    year < 1000 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offset >= 1440 ||
    zone.slice(4, 6) > "59"
  )
    return deferNow("--now needs argparse");
  return stamp([year, month, day, hour, minute, second], zone.startsWith("-") ? -offset : offset);
}

/** The instant of a `flagStamp` or `localStamp` text, keeping the offset it was written with. */
export function stampToNow(iso: string): Now {
  const zone = iso.slice(19);
  const minutes = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6));
  return { ms: Date.parse(iso), offsetMinutes: zone.startsWith("-") ? -minutes : minutes };
}

/** The local wall clock with its UTC offset, as `datetime.now().astimezone().isoformat()`. */
export function localStamp(now: Date): string {
  const offset = -now.getTimezoneOffset();
  if (!Number.isInteger(offset)) return deferNow("UTC offset with seconds");
  const at = new Date(now.getTime() + offset * 60_000);
  return stamp(
    [
      at.getUTCFullYear(),
      at.getUTCMonth() + 1,
      at.getUTCDate(),
      at.getUTCHours(),
      at.getUTCMinutes(),
      at.getUTCSeconds(),
    ],
    offset,
  );
}
