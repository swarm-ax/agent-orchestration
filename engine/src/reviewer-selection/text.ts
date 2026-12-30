import { floatRepr } from "../commands/landing/forge/py-json.ts";
import { SelectionRefusal } from "../commands/shared/result.ts";
import { pyRepr } from "../core/policy-text.ts";
import type { YamlValue } from "../core/yaml.ts";
import { strip } from "../core/yaml.ts";

export { Defer } from "../commands/review/report-text.ts";
export { casefold } from "../plan-catalog/states.ts";

export function invalidSelection(problem: string, action: string): never {
  throw new SelectionRefusal(problem, action);
}

/** Python str for YAML spellings, including repr of container members. */
export function yamlSpelling(value: YamlValue | undefined, nested = false): string {
  if (value === undefined || value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") return nested ? pyRepr(value) : value;
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : floatRepr(value);
  if (Array.isArray(value))
    return "[" + value.map((item) => yamlSpelling(item, true)).join(", ") + "]";
  return (
    "{" +
    Array.from(value)
      .map(([key, item]) => pyRepr(key) + ": " + yamlSpelling(item, true))
      .join(", ") +
    "}"
  );
}

export function offerText(value: unknown): string {
  return typeof value === "string"
    ? value
    : invalidSelection("an offer is not a string", "supply offers as provider:model strings");
}

/** Python `str.isspace()` for one character. */
export const isSpace = (char: string): boolean => strip(char) === "";

/** `norm`: lowercase, runs of anything outside [a-z0-9] become one "-", stripped of "-". */
export function norm(text: string): string {
  let out = "";
  let dash = false;
  for (const char of text.toLowerCase()) {
    const plain = (char >= "a" && char <= "z") || (char >= "0" && char <= "9");
    if (plain) {
      if (dash && out !== "") out += "-";
      out += char;
      dash = false;
    } else dash = true;
  }
  return out;
}

/** `model_spellings(raw, separators)`: the whole string, then the tail after each separator. */
export function modelSpellings(raw: string, separators = ":/"): string[] {
  const text = strip(raw);
  let head = text;
  for (let at = 0; at < text.length; at++)
    if (isSpace(text.charAt(at))) {
      head = text.slice(0, at);
      break;
    }
  const lastSlash = head.lastIndexOf("/");
  const spellings = [text];
  for (let at = 0; at < head.length; at++) {
    const char = head.charAt(at);
    if (separators.includes(char) && (char !== ":" || lastSlash < 0 || at < lastSlash))
      spellings.push(text.slice(at + 1));
  }
  return spellings;
}

/** `count` ASCII digits start at `from`. */
function digits(text: string, from: number, count: number): boolean {
  if (from < 0 || from + count > text.length) return false;
  for (let at = from; at < from + count; at++) {
    const char = text.charAt(at);
    if (char < "0" || char > "9") return false;
  }
  return true;
}

/** `-20dd-dd-dd` ends at `end`: a dated snapshot suffix. */
const dashed = (text: string, end: number): boolean =>
  end >= 11 &&
  text.startsWith("-20", end - 11) &&
  digits(text, end - 8, 2) &&
  text.charAt(end - 6) === "-" &&
  digits(text, end - 5, 2) &&
  text.charAt(end - 3) === "-" &&
  digits(text, end - 2, 2);

/** `-20dddddd` ends at `end`. */
const compact = (text: string, end: number): boolean =>
  end >= 9 && text.startsWith("-20", end - 9) && digits(text, end - 6, 6);

/** Removes `-20YYMMDD` or `-20YY-MM-DD` at the end; callers pass stripped text (Python `$` also allows a final "\n"). */
export function modelSnapshotBase(raw: string): string {
  if (dashed(raw, raw.length)) return raw.slice(0, -11);
  return compact(raw, raw.length) ? raw.slice(0, -9) : raw;
}
