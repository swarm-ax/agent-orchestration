import type { YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold, defaultStatePrefixes, type StatePrefixes } from "../../plan-catalog/states.ts";

// The callers read no assets (`requireHost`) or admit interpreted text only (`openAssets`): no `ß`,
// non-ASCII digit or space, so `isprintable` and `isalnum` are the Latin-1 ones.
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e\xc0-\xd6\xd8-\xf6\xf8-\xff]+$`);
const LEAD = pythonRegex(String.raw`^[A-Za-z0-9\xc0-\xd6\xd8-\xf6\xf8-\xff]`);

/** One state word: a trimmed, printable string that starts alphanumerically. */
const validWord = (word: string): boolean =>
  PRINTABLE.test(word) && LEAD.test(word) && !word.endsWith(" ");

/** `valid_state_prefixes`: known groups, non-empty lists of trimmed printable words, no word twice (by `casefold`). */
export function validPrefixes(value: YamlValue | undefined): StatePrefixes | undefined {
  if (!(value instanceof Map)) return undefined;
  const merged: Record<string, readonly string[]> = { ...defaultStatePrefixes };
  for (const [kind, words] of Array.from(value)) {
    if (typeof kind !== "string" || !Object.hasOwn(defaultStatePrefixes, kind)) return undefined;
    if (!Array.isArray(words) || words.length === 0) return undefined;
    const list = words.filter((word): word is string => typeof word === "string" && word !== "");
    if (list.length !== words.length || !list.every(validWord)) return undefined;
    merged[kind] = list;
  }
  const all = Object.values(merged).flatMap((group) => group.map(casefold));
  return new Set(all).size === all.length ? merged : undefined;
}
