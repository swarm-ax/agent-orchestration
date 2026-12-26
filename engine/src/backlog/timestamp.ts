import { pythonRegex } from "../parity/regex.ts";
import { UnsupportedBacklog } from "./identity.ts";

const datePrefix = pythonRegex("^[0-9]{4}");
const supported = pythonRegex(
  String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:[.,]([0-9]+))?(Z|([+-])([0-9]{2}):([0-9]{2}))?\Z`,
);

/** Interpret supported Python ISO timestamps without rounding away the last microsecond. */
export function backlogMicros(raw: unknown, requireOffset = false): number | null {
  const value = typeof raw === "string" || typeof raw === "number" ? String(raw) : "";
  if (!datePrefix.test(value)) return null;
  const match = supported.exec(value);
  if (match === null) throw new UnsupportedBacklog("timestamp outside the supported ISO form");
  if (requireOffset && match[8] === undefined) return null;
  return epochMicros(match);
}

function epochMicros(match: RegExpExecArray): number | null {
  const year = Number(match[1]),
    month = Number(match[2]),
    day = Number(match[3]);
  const hour = Number(match[4]),
    minute = Number(match[5]),
    second = Number(match[6]);
  const offsetHour = Number(match[10] ?? 0),
    offsetMinute = Number(match[11] ?? 0);
  // Offsets containing an out-of-range minute are outside the admitted ISO forms.
  if (offsetMinute > 59) throw new UnsupportedBacklog("noncanonical timestamp offset");
  if (year === 0 || hour > 23 || minute > 59 || second > 59 || offsetHour > 23) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  const sign = match[9] === "-" ? -1 : 1;
  const offsetSeconds = sign * (offsetHour * 3600 + offsetMinute * 60);
  // Resolve the offset at whole-second precision before adding the fractional part.
  const seconds = date.getTime() / 1000 + hour * 3600 + minute * 60 + second - offsetSeconds;
  const fraction = Number((match[7] ?? "").slice(0, 6).padEnd(6, "0"));
  const micros = seconds * 1e6 + fraction;
  if (!Number.isSafeInteger(micros))
    throw new UnsupportedBacklog("timestamp outside the microsecond range");
  return micros;
}

export function ageMicros(now: number, past: number): number {
  const elapsed = now - past;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(past) || !Number.isSafeInteger(elapsed))
    throw new UnsupportedBacklog("timestamp age outside the microsecond range");
  return elapsed;
}
