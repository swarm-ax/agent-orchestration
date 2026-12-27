import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant, type Instant } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { isMap, own, type Json } from "./listing.ts";

const QUOTA_CODES = new Set([
  "usage_limit_exceeded",
  "rate_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_spend_limit_exceeded",
]);
export const casefoldTrap = pythonRegex("[İıſK]", "g");
const numericKey = pythonRegex(String.raw`^[0-9]+\Z`);
const quotaMessage = pythonRegex(
  String.raw`\b(?:usage limit|rate limit|quota)\s+(?:reached|exceeded)\b|\b(?:hit|exceeded) your usage limit\b`,
  "i",
);
const zonedReset = pythonRegex(
  String.raw`\b(\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})\b`,
);
const unit = String.raw`days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s`;
const relative = pythonRegex(
  String.raw`(?:resets?|try again)\s+in\s+((?:\d+\s*(?:${unit})(?![A-Za-z])(?:[\s,]+(?:and\s+)?)?)+)`,
  "i",
);
const amount = pythonRegex(String.raw`(\d+)\s*(${unit})(?![A-Za-z])`, "ig");
const seconds = new Map([
  ["d", 86400],
  ["h", 3600],
  ["m", 60],
  ["s", 1],
]);

// Bound the years so the comparison of two microsecond timestamps stays exact in a JS number.
const stampPattern = pythonRegex(
  String.raw`^(?:19\d\d|20\d\d|21\d\d|2200)-\d\d-\d\dT(\d\d):\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)\Z`,
);

export function codexStamp(value: unknown): Instant | undefined {
  if (value === undefined || value === null) return undefined;
  const match = typeof value === "string" ? stampPattern.exec(value) : null;
  if (match === null || match[1] === "24") return deferNow("Codex timestamp needs Python");
  return parseInstant(value);
}

function relativeReset(message: string, stamp: Instant): string | undefined {
  const duration = relative.exec(message)?.[1];
  if (duration === undefined) return undefined;
  let total = 0;
  for (const match of duration.matchAll(amount)) {
    total += Number(match[1]) * (seconds.get(match[2]?.charAt(0).toLowerCase() ?? "") ?? 0);
  }
  if (total > 1_000_000_000) deferNow("Codex relative reset range needs Python");
  if (total === 0) return undefined;
  const wall = Date.parse(stamp.iso.slice(0, 19) + "Z");
  return new Date(wall + total * 1000).toISOString().slice(0, 19) + stamp.iso.slice(19);
}

function errorCode(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (raw === undefined || raw === null) return undefined;
  if (!isMap(raw)) return deferNow("Codex error code needs Python");
  const keys = Object.keys(raw);
  // JS enumerates integer keys first. Python uses the order in the JSON document.
  if (keys.some((key) => numericKey.test(key))) deferNow("Codex error code needs Python");
  return keys[0];
}

/** A quota error may carry a reset field, a relative duration, or a zoned date in its message. */
export function codexError(error: Json, stamp: Instant | undefined): [string | null, string?] {
  const code = errorCode(own(error, "codex_error_info"));
  if (code === "thread_rollback_failed" || code === "active_turn_not_steerable") return [null];
  const raw = own(error, "message");
  const message = typeof raw === "string" ? raw : "";
  const specialFold = message.search(casefoldTrap) >= 0;
  if (!QUOTA_CODES.has(code ?? "")) {
    if (specialFold) deferNow("casefold needs Python");
    if (!quotaMessage.test(message)) return ["failed"];
  }
  const explicit = codexStamp(own(error, "reset_at"));
  if (explicit !== undefined) return ["quota", explicit.iso];
  if (stamp === undefined) return ["quota"];
  if (specialFold) deferNow("casefold needs Python");
  const reset = relativeReset(message, stamp);
  if (reset !== undefined) return ["quota", reset];
  const match = zonedReset.exec(message);
  if (match === null) return ["quota"];
  const [, date, hour, minute, second = "00", zone = "Z"] = match;
  const offset = zone.length === 5 ? zone.slice(0, 3) + ":" + zone.slice(3) : zone;
  const zoned = codexStamp(`${date}T${hour?.padStart(2, "0")}:${minute}:${second}${offset}`);
  return zoned === undefined ? ["quota"] : ["quota", zoned.iso];
}
