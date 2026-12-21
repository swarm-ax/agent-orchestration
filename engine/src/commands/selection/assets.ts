import { readFileSync, statSync } from "node:fs";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "./types.ts";

const OPAQUE = Symbol("opaque");
type Entry = string | number | boolean | null | typeof OPAQUE;
export type Preferences = Map<string, Entry>;
type Plain = Exclude<Entry, typeof OPAQUE>;

const keyLine = pythonRegex(String.raw`^("[^"]*"|'[^']*'|[\w.-]+)[ ]*:(?:[ ]+(.*))?$`);
const special = pythonRegex(String.raw`^[\[{&!|>*?@\x60%]`);
const whole = pythonRegex(String.raw`^-?[0-9]+$`);
const quoted = pythonRegex(String.raw`^(["'])(.*)\1$`);

const comment = pythonRegex(String.raw`(^|\s)#`);
const quotes = pythonRegex(String.raw`["']`);

/** Drop a trailing ` # comment`; a line mixing quotes and `#` is left to Python. */
function uncomment(line: string): string {
  const at = line.search(comment);
  if (at >= 0 && quotes.test(line)) deferNow("quoted comment text");
  return at < 0 ? line : line.slice(0, at);
}

// Floats and out-of-range integers stay strings: both fail every integer check, as in Python.
function scalar(text: string): Plain {
  if (text === "null" || text === "~") return null;
  if (text === "true" || text === "false") return text === "true";
  const inner = quoted.exec(text);
  if (inner !== null) return inner[2] ?? "";
  return whole.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : text;
}

type Frame = { indent: number; key: string };
type Cursor = { stack: Frame[]; inside: boolean; seen: boolean; skip: number; blocks: number };

/** A column-0 line: starts or ends the `preferences:` block; anything but a key is not a mapping. */
function topLevel(at: Cursor, text: string): void {
  if (!keyLine.test(text)) deferNow("not a top-level mapping");
  at.seen = true;
  at.inside = text.startsWith("preferences:");
  at.blocks += Number(at.inside);
  if (at.inside && text !== "preferences:") deferNow("preferences is not a plain block");
  at.stack.length = 0;
  at.skip = -1;
}

/** One key or list line inside `preferences:`; lists, flow and block values become opaque. */
function entry(prefs: Preferences, at: Cursor, text: string, indent: number): void {
  const here = () => at.stack.map((frame) => frame.key).join(".");
  const match = text.startsWith("-") ? null : keyLine.exec(text);
  if (match === null) {
    if (!text.startsWith("-") || at.stack.length === 0) deferNow("unsupported assets syntax");
    prefs.set(here(), OPAQUE);
    at.skip = at.stack.at(-1)?.indent ?? 0;
    return;
  }
  let sibling = indent;
  while ((at.stack.at(-1)?.indent ?? -1) >= indent) sibling = at.stack.pop()?.indent ?? indent;
  // Python discards lines that are indented under a value or off their siblings' column.
  if (sibling !== indent || (at.stack.length > 0 && prefs.has(here())))
    deferNow("irregular indentation");
  at.stack.push({ indent, key: (match[1] ?? "").replace(quoted, "$2") });
  const value = (match[2] ?? "").trim();
  if (special.test(value)) {
    prefs.set(here(), OPAQUE);
    at.skip = indent;
  } else if (value !== "") prefs.set(here(), scalar(value));
}

/** Flat `dotted.path -> scalar` view of `preferences:`. */
export function readPreferences(path: string): Preferences {
  const info = statSync(path, { throwIfNoEntry: false });
  if (info === undefined) return new Map();
  if (!info.isFile()) deferNow("assets path is not a regular file");
  const prefs: Preferences = new Map();
  const at: Cursor = { stack: [], inside: false, seen: false, skip: -1, blocks: 0 };
  for (const raw of readFileSync(path, "utf8").replace("\ufeff", "").split("\n")) {
    const line = uncomment(raw.replace("\r", "")).trimEnd();
    const text = line.trim();
    const indent = line.length - line.trimStart().length;
    const dash = text.startsWith("-");
    if (text === "" || text === "---" || text === "...") continue;
    if (line.slice(0, indent).includes("\t")) deferNow("tab indentation");
    if (indent === 0 && dash && !at.seen) deferNow("not a top-level mapping");
    if (indent === 0 && !dash) topLevel(at, text);
    else if (at.inside && !(at.skip >= 0 && (indent > at.skip || (dash && indent >= at.skip)))) {
      at.skip = -1;
      entry(prefs, at, text, indent);
    }
  }
  if (at.blocks > 1) deferNow("duplicate preferences block");
  return prefs;
}

/** Scalar at `path`, `undefined` when absent; defers on a value the reader cannot model. */
export function preference(prefs: Preferences, path: string): Plain | undefined {
  const value = prefs.get(path);
  return value === OPAQUE ? deferNow(`preferences.${path} is not a plain scalar`) : value;
}

/** Scalar children of the mapping at `path`, in file order. */
export function preferenceMap(prefs: Preferences, path: string): [string, Plain][] {
  if (prefs.get(path) === OPAQUE) deferNow(`preferences.${path} is not a plain mapping`);
  return [...prefs]
    .filter(([key]) => key.startsWith(path + ".") && !key.slice(path.length + 1).includes("."))
    .map(([key, value]) => [
      key.slice(path.length + 1),
      value === OPAQUE ? deferNow("nested value") : value,
    ]);
}
