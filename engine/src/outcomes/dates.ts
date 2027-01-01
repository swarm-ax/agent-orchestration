import { floatRepr } from "../commands/landing/forge/py-json.ts";
import { utcTime } from "../reviewer-selection/quota.ts";

function textStamp(value: string): number | undefined {
  const at = utcTime(value.replaceAll("Z", "+00:00"));
  return at === undefined ? undefined : Math.round(at * 1000);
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
