import type { YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold, defaultStatePrefixes, type StatePrefixes } from "../../plan-catalog/states.ts";

// The assets bytes are ASCII here (`requireHost`), so `isprintable` and `isalnum` are the ASCII ones.
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]+$`);
const LEAD = pythonRegex(String.raw`^[A-Za-z0-9]`);

/** One state word: a trimmed, printable string that starts alphanumerically. */
const validWord = (word: string): boolean =>
  PRINTABLE.test(word) && LEAD.test(word) && !word.endsWith(" ");

/** `valid_state_prefixes`: known groups, non-empty lists of trimmed printable words, no word twice (by `casefold`). */
export function validPrefixes(value: YamlValue | undefined): StatePrefixes | undefined {
  if (!(value instanceof Map)) return undefined;
  const merged: Record<string, readonly string[]> = { ...defaultStatePrefixes };
  for (const [kind, words] of value) {
    if (typeof kind !== "string" || !Object.hasOwn(defaultStatePrefixes, kind)) return undefined;
    if (!Array.isArray(words) || words.length === 0) return undefined;
    const list = words.filter((word): word is string => typeof word === "string" && word !== "");
    if (list.length !== words.length || !list.every(validWord)) return undefined;
    merged[kind] = list;
  }
  const all = Object.values(merged).flatMap((group) => group.map(casefold));
  return new Set(all).size === all.length ? merged : undefined;
}
