// Timestamp presence for owner holds. Python stores the supplied spelling and only
// uses the parsed value to validate --after or to tell if a follow-up is dated.
import { pyRepr } from "../core/entry.ts";
import { strip, type YamlMap } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { parseTime } from "../reviewer-selection/quota.ts";
import { deferNow } from "./types.ts";

const CALENDAR = pythonRegex(
  String.raw`^([0-9]{4})(-?)[0-9]{2}\2[0-9]{2}(?:[^0-9Z]([0-9]{2})(?:(:?)[0-9]{2}(?:\4[0-9]{2}(?:[.,][0-9]+)?)?)?(?:[Zz]|[+-][0-9]{2}(?::?[0-9]{2})?)?)?\Z`,
);
const YEAR = pythonRegex(String.raw`^[0-9]{4}`);

function readsTime(value: string, reason: string): boolean {
  if (!YEAR.test(value)) return false;
  const match = CALENDAR.exec(value) ?? deferNow(reason);
  if (match[3] === "24") deferNow(reason);
  if (match[1] === "0000" || value.endsWith("z")) return false;
  return parseTime(value, { ms: 0, offsetMinutes: 0 }) !== undefined;
}

export function afterProblem(raw: string): string | undefined {
  const value = strip(raw);
  if (pythonRegex(String.raw`[^\x00-\x7f]`).test(value)) deferNow("non-ASCII text");
  return readsTime(value, "--after format needs Python")
    ? undefined
    : `invalid --after timestamp ${pyRepr(raw)} (expected ISO date or datetime)`;
}

export function hasFollowupDate(entry: YamlMap): boolean {
  return ["recorded_at", "after", "seen_at"].some((key) => {
    const value = entry.get(key);
    if (typeof value !== "string" || strip(value) !== value) return false;
    return readsTime(value, "unmodeled followup timestamp");
  });
}
