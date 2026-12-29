import { createHash } from "node:crypto";

import { parseYaml, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { skillFile } from "../../skill-dir.ts";
import { deferNow } from "../selection/types.ts";
import { ASSETS_EXAMPLE_YAML } from "./check-example.ts";
import { readIfPresent } from "./files.ts";

const quoted = pythonRegex(String.raw`(?<![^\s[{,:])("(?:\\.|[^"\\])*"|'(?:''|[^'])*')`);
const line = pythonRegex(
  String.raw`^( *)(- )?(?:(?P<key>[A-Za-z0-9_.-]+):(?P<value>| .*)|(?P<item>[^\s:&!*>|%@?].*))\Z`,
);
const wildcardLine = pythonRegex(
  String.raw`^( *)(- )?(?:(?P<key>\*):(?P<value>| .*)|(?P<item>[^\s:&!*>|%@?].*))\Z`,
);
const innermost = pythonRegex(String.raw`\{[^{}\[\]]*\}|\[[^{}\[\]]*\]`);
const comment = pythonRegex(String.raw`(?: +|^)#.*$| +$`);
const marker = pythonRegex(String.raw`^[&!*>|%@?"']`);
const opener = pythonRegex(String.raw`^[\[{]`);
const flow = pythonRegex(String.raw`^(?:\[.*\]|\{.*\})$`);
const anchor = pythonRegex(String.raw`[&!*]`);
// What both parsers read as a number; every other unquoted scalar stays a string.
const number = pythonRegex(String.raw`^-?[0-9]+(?:\.[0-9]+)?\Z`);
const delimiter = pythonRegex(String.raw`[\[\]{},:]`);
// Rounding can turn a float, which Python refuses as an integer, into one. Python reads a score
// as a number either way, so a `decimal` one may be integral.
const inexact = (part: string, decimal: boolean): boolean => {
  const token = part.trim();
  return (
    number.test(token) &&
    (token.length >= 15 || (!decimal && token.includes(".") && Number.isInteger(Number(token))))
  );
};
const scoresFlow = pythonRegex(String.raw`(?<![A-Za-z0-9_.-])scores: *\{[^{}\[\]]*\}`);
// Beyond ASCII only letters, marks, punctuation and symbols: no digit, space, separator or format
// character, which either parser may read as more than text. "?" marks an explicit key.
const foreign = pythonRegex(String.raw`[^\x00-\x7F\p{L}\p{M}\p{P}\p{S}]|\?`);
const SPACES = "\t \r \v \f \x1c \x1d \x1e \x1f \x85 \u2028 \u2029".split(" ");
// A quoted key is read as its unquoted spelling, so it can collide with a plain one.
const aliasKey = pythonRegex(String.raw`^[\p{L}0-9_.-]+\Z`);
const bareKey = pythonRegex(String.raw`^[A-Za-z0-9_.-]+\Z`);
const dashed = pythonRegex(String.raw`^ *(?:- +)+\Z`);
const trailer = pythonRegex(String.raw`^ *(?:#.*)?\Z`);
// A bracket that does not open or close a whole node: Python reads text, or one map over two.
const stray = pythonRegex(String.raw`[^\[{,: ] *[\[{]|[\]}] *[^\]}, ]`);
const openQuote = pythonRegex(String.raw`(?<![^\s\[{,:])["']`);
// Python reads such a dash item as a map even though the key is not one `line` reads.
const nestedItem = pythonRegex(String.raw`^[^\s"'{\[][^:]*:(\s|$)`);

function balanced(value: string): boolean {
  const open: string[] = [];
  for (const char of value) {
    if (char === "[") open.push("]");
    else if (char === "{") open.push("}");
    else if ((char === "]" || char === "}") && open.pop() !== char) return false;
  }
  return open.length === 0;
}

function uniqueFlowKeys(value: string): boolean {
  let rest = value;
  for (let inner = innermost.exec(rest); inner; inner = innermost.exec(rest)) {
    const body = inner[0].startsWith("{") ? inner[0].slice(1, -1) : "";
    const parts = body.split(",");
    // Python drops only a blank last part; two blank ones are a repeated empty key.
    if (parts.at(-1)?.trim() === "") parts.pop();
    const keys = parts.map((part) => part.slice(0, part.indexOf(":")).trim());
    if (parts.some((part) => !part.includes(":")) || new Set(keys).size < keys.length) return false;
    rest = rest.slice(0, inner.index) + "0" + rest.slice(inner.index + inner[0].length);
  }
  return true;
}

function plainValue(value: string): boolean {
  if (marker.test(value)) return false;
  if (!opener.test(value)) return true;
  // A quote left open would hide brackets from Python.
  if (!flow.test(value) || openQuote.test(value) || stray.test(value)) return false;
  return balanced(value) && !anchor.test(value) && uniqueFlowKeys(value);
}

type Level = { indent: number; keys: Set<string>; seq: boolean; scores: boolean };
type Entry = { indent: number; dash: boolean; key: string | undefined; value: string };

function entryOf(text: string, allowWildcard = false): Entry | undefined {
  const match = (allowWildcard ? wildcardLine : line).exec(text);
  if (match === null) return undefined;
  const [, spaces = "", dash, key, value, item] = match;
  if (dash !== undefined && item !== undefined && nestedItem.test(item)) return undefined;
  return {
    indent: spaces.length + (dash === undefined ? 0 : 2),
    dash: dash !== undefined,
    key,
    value: (value ?? item ?? "").trim(),
  };
}

/** `opened` says the last key has no value yet, and `scores` that it is or lies under `scores`. */
function place(levels: Level[], entry: Entry, opened: boolean, scores: boolean): boolean {
  const top = levels.at(-1)?.indent ?? -1;
  if (entry.indent > top) {
    // A dash opens a list only at or right of the open key: compare its own column, not the item's.
    if (!opened || entry.indent < top + 2 * Number(entry.dash)) return false;
    levels.push({ indent: entry.indent, keys: new Set(), seq: entry.dash, scores });
  } else {
    while ((levels.at(-1)?.indent ?? -1) > entry.indent) levels.pop();
    const level = levels.at(-1);
    if (level?.indent !== entry.indent || (entry.dash && !level.seq)) return false;
    if (entry.dash) level.keys.clear();
  }
  const keys = levels.at(-1)?.keys ?? new Set<string>();
  if (entry.key === undefined) return entry.dash && keys.add("").size > 0; // "": a closed item
  if (keys.has("") || keys.has(entry.key)) return false;
  keys.add(entry.key);
  return true;
}

/** The line with each quoted key unquoted and each other quoted scalar as `q`. */
function unquotedLine(
  source: string,
  aliases: boolean,
  wildcards = false,
): { bare: string; wildcardKey: boolean } | undefined {
  const pieces = source.split(quoted);
  let wildcardKey = false;
  for (let at = 1; at < pieces.length; at += 2) {
    const before = at === 1 ? (pieces[0] ?? "") : "";
    const key = pieces[at + 1]?.trimStart().startsWith(":") === true;
    const content = pieces[at]?.slice(1, -1) ?? "";
    // Python reads a dash item that opens with a quote as one scalar, never as a map.
    if (dashed.test(before) && !trailer.test(pieces.slice(at + 1).join(""))) return undefined;
    const star = wildcards && content === "*";
    if (key && !star && !(aliases ? aliasKey : bareKey).test(content)) return undefined;
    if (key && star) wildcardKey = true;
    pieces[at] = key ? content : "q";
  }
  return { bare: pieces.join(""), wildcardKey };
}

/** No number of this line can be read differently by Python: only scores may be integral decimals. */
function exactNumbers(entry: Entry, scored: boolean, scores: boolean): boolean {
  // With the flow maps of `scores` set aside, what is left may still hold an integer field.
  const rest = scores ? entry.value.split(scoresFlow).join("scores: 0") : entry.value;
  const long = entry.value.split(delimiter).some((part) => inexact(part, true));
  return !long && (scored || !rest.split(delimiter).some((part) => inexact(part, false)));
}

/** `scores` allows integral decimals under a `scores` key, as a catalog file has them. */
function plainYaml(text: string, scores: boolean, aliases: boolean, wildcards: boolean): boolean {
  if (SPACES.some((char) => text.includes(char))) return false;
  const levels: Level[] = [];
  let opened = true;
  let scored = false;
  for (const source of text.split("\n")) {
    const unquoted = unquotedLine(
      source,
      aliases && source.trimStart().startsWith("repo_aliases: {"),
      wildcards,
    );
    const bare = unquoted?.bare.replace(comment, "");
    if (bare === "") continue;
    if (bare === undefined || foreign.test(bare)) return false;
    const entry = entryOf(bare, unquoted?.wildcardKey === true);
    if (entry === undefined || !plainValue(entry.value)) return false;
    if (!place(levels, entry, opened, scored)) return false;
    scored = scores && (entry.key === "scores" || levels.at(-1)?.scores === true);
    if (!exactNumbers(entry, scored, scores)) return false;
    opened = entry.key !== undefined && entry.value === "";
  }
  return true;
}

export function plainMapping(
  text: string,
  scores = false,
  aliases = false,
  wildcards = false,
): YamlMap {
  const parsed = plainYaml(text, scores, aliases, wildcards) ? parseYaml(text) : undefined;
  return parsed instanceof Map ? parsed : deferNow("YAML needs Python");
}

export const mapping = (
  path: string,
  absent: string,
  max: number,
  aliases = false,
  read = readIfPresent,
): YamlMap => plainMapping(read(path, max) ?? deferNow(absent), false, aliases);

export function pinned(name: string, sha256: string, max: number): YamlMap {
  const text = readIfPresent(skillFile(name), max) ?? "";
  if (createHash("sha256").update(text).digest("hex") !== sha256) deferNow(`${name} is not pinned`);
  return parseYaml(text) as YamlMap;
}

export const bundledExample = (): YamlMap => parseYaml(ASSETS_EXAMPLE_YAML) as YamlMap;
