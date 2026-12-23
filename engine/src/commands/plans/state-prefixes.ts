import { isAscii } from "../../commands-plans/types.ts";
import type { YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold, defaultStatePrefixes, type StatePrefixes } from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";

// Printable ASCII and the Latin letters of U+00C0..U+024F: text whose `isprintable`, `isalnum` and
// `casefold` the engine decides; any other character defers to Python's tables.
const WORD = pythonRegex(
  String.raw`^(?:[\x20-\x7e]|[\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u024f])+$`,
  "u",
);
const LEAD = pythonRegex(String.raw`^[A-Za-z0-9\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u024f]`, "u");

/** One state word: the oracle needs a plain, trimmed, printable string that starts alphanumerically. */
function checkWord(word: string): boolean {
  if (!WORD.test(word)) deferNow("state prefix text needs Python's character tables");
  return LEAD.test(word) && !word.endsWith(" ");
}

/** `valid_state_prefixes`: known groups, non-empty lists of trimmed printable words, no word twice (by `casefold`). */
export function validPrefixes(value: YamlValue | undefined): StatePrefixes | undefined {
  if (!(value instanceof Map)) return undefined;
  const merged: Record<string, readonly string[]> = { ...defaultStatePrefixes };
  for (const [kind, words] of value) {
    if (typeof kind !== "string" || !Object.hasOwn(defaultStatePrefixes, kind)) return undefined;
    if (!Array.isArray(words) || words.length === 0) return undefined;
    const list = words.filter((word): word is string => typeof word === "string" && word !== "");
    if (list.length !== words.length || !list.every(checkWord)) return undefined;
    merged[kind] = list;
  }
  const all = Object.values(merged).flatMap((group) => group.map(casefold));
  return new Set(all).size === all.length ? merged : undefined;
}

/** The first word of a group as the oracle writes it into a plan; text beyond ASCII defers (the writer is Latin-1). */
export function writtenWord(
  host: { readonly prefixes: StatePrefixes },
  kind: string,
  fallback: string,
): string {
  const word = host.prefixes[kind]?.[0] ?? fallback;
  return isAscii(word) ? word : deferNow("state word beyond ASCII");
}
