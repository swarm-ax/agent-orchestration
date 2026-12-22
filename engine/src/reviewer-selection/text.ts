import { Defer, isAscii } from "../commands/review/report-text.ts";
// Python string rules the catalog code relies on: `norm`, `model_spellings`, `model_snapshot_base`
// and `casefold`, without regular expressions. Input whose result depends on the running
// Python's Unicode tables raises Defer, so the caller leaves it to Python.
import { strip } from "../core/yaml.ts";

export { Defer };

/** Python `str.isspace()` for one character. */
export const isSpace = (char: string): boolean => strip(char) === "";

/** `str.casefold()`; a non-ASCII value could fold differently from `toLowerCase`, so it defers. */
export function casefold(text: string): string {
  if (!isAscii(text))
    throw new Defer("reviewer selection: a non-ASCII value needs Python casefold");
  return text.toLowerCase();
}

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
export function digits(text: string, from: number, count: number): boolean {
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
