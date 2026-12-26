import { pythonRegex } from "../parity/regex.ts";
import { parseInstant } from "../supervision/text.ts";
import { UnsupportedBacklog } from "./identity.ts";

const datePrefix = pythonRegex("^[0-9]{4}");
const supported = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.,][0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})?\Z`,
);

/** Interpret supported Python ISO timestamps without rounding away the last microsecond. */
export function backlogMicros(raw: unknown, requireOffset = false): number | null {
  const value = typeof raw === "string" || typeof raw === "number" ? String(raw) : "";
  if (!datePrefix.test(value)) return null;
  if (!supported.test(value))
    throw new UnsupportedBacklog("timestamp outside the supported ISO form");
  if (value.startsWith("0000-") || value.slice(11, 13) === "24") return null;
  // Offsets containing an out-of-range minute are outside the admitted ISO forms.
  if ((value.at(-6) === "+" || value.at(-6) === "-") && Number(value.slice(-2)) > 59)
    throw new UnsupportedBacklog("noncanonical timestamp offset");
  const instant = parseInstant(value);
  if (instant === undefined || (requireOffset && !instant.offset)) return null;
  if (!Number.isSafeInteger(instant.micros))
    throw new UnsupportedBacklog("timestamp outside the microsecond range");
  return instant.micros;
}

export function ageMicros(now: number, past: number): number {
  const elapsed = now - past;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(past) || !Number.isSafeInteger(elapsed))
    throw new UnsupportedBacklog("timestamp age outside the microsecond range");
  return elapsed;
}
