import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { parseYaml, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";
import { readIfPresent } from "./files.ts";

const quoted = pythonRegex(String.raw`(?<![^\s[{,:])("(?:\\.|[^"\\])*"|'(?:''|[^'])*')`);
const line = pythonRegex(
  String.raw`^( *)(- )?(?:(?P<key>[A-Za-z0-9_.-]+):(?P<value>| .*)|(?P<item>[^\s:&!*>|%@?].*))\Z`,
);
const innermost = pythonRegex(String.raw`\{[^{}\[\]]*\}|\[[^{}\[\]]*\]`);
const comment = pythonRegex(String.raw`(?: +|^)#.*$| +$`);
const marker = pythonRegex(String.raw`^[&!*>|%@?"']`);
const opener = pythonRegex(String.raw`^[\[{]`);
const flow = pythonRegex(String.raw`^(?:\[.*\]|\{.*\})$`);
const anchor = pythonRegex(String.raw`[&!*]`);
const numeric = pythonRegex(String.raw`(-?\.?[0-9][0-9_.]*(?:[eE][+-]?[0-9]+)?)`);
// Rounding can turn a float, which Python refuses as an integer, into one.
const inexact = (token: string, at: number): boolean =>
  at % 2 === 1 &&
  (token.length >= 15 || (pythonRegex("[.eE]").test(token) && Number.isInteger(Number(token))));
const foreign = pythonRegex(String.raw`[^\x00-\x7F]|\?`); // "?" marks an explicit key
const SPACES = ["\t", "\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"];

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
    const parts = body.split(",").filter((part) => part.trim() !== "");
    const keys = parts.map((part) => part.slice(0, part.indexOf(":")).trim());
    if (parts.some((part) => !part.includes(":")) || new Set(keys).size < keys.length) return false;
    rest = rest.slice(0, inner.index) + "0" + rest.slice(inner.index + inner[0].length);
  }
  return true;
}

function plainValue(value: string): boolean {
  if (marker.test(value)) return false;
  if (!opener.test(value)) return true;
  return flow.test(value) && balanced(value) && !anchor.test(value) && uniqueFlowKeys(value);
}

type Level = { indent: number; keys: Set<string>; seq: boolean };
type Entry = { indent: number; dash: boolean; key: string | undefined; value: string };

function entryOf(text: string): Entry | undefined {
  const match = line.exec(text);
  if (match === null) return undefined;
  const [, spaces = "", dash, key, value, item] = match;
  return {
    indent: spaces.length + (dash === undefined ? 0 : 2),
    dash: dash !== undefined,
    key,
    value: (value ?? item ?? "").trim(),
  };
}

function place(levels: Level[], entry: Entry, opened: boolean): boolean {
  const top = levels.at(-1)?.indent ?? -1;
  if (entry.indent > top) {
    // A dash opens a list only at or right of the open key: compare its own column, not the item's.
    if (!opened || entry.indent < top + 2 * Number(entry.dash)) return false;
    levels.push({ indent: entry.indent, keys: new Set(), seq: entry.dash });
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

function plainYaml(text: string): boolean {
  if (SPACES.some((char) => text.includes(char))) return false;
  const names: string[] = [];
  const levels: Level[] = [];
  let opened = true;
  for (const source of text.split("\n")) {
    const pieces = source.split(quoted);
    if (pieces.some((part, at) => at % 2 === 0 && at > 0 && part.trimStart().startsWith(":")))
      return false;
    const parts = pieces.map((part, at) => {
      if (at % 2 === 0) return part;
      if (!names.includes(part)) names.push(part);
      return `q${names.indexOf(part)}`;
    });
    const bare = parts.join("").replace(comment, "");
    if (bare === "") continue;
    if (foreign.test(bare) || bare.split(numeric).some(inexact)) return false;
    const entry = entryOf(bare);
    if (entry === undefined || !plainValue(entry.value) || !place(levels, entry, opened))
      return false;
    opened = entry.key !== undefined && entry.value === "";
  }
  return true;
}

export function mapping(path: string, absent: string, max: number): YamlMap {
  const text = readIfPresent(path, max) ?? deferNow(absent);
  const parsed = plainYaml(text) ? parseYaml(text) : undefined;
  return parsed instanceof Map ? parsed : deferNow("YAML needs Python");
}

export function pinned(name: string, sha256: string, max: number): YamlMap {
  const url = new URL(`../../../../skills/agent-orchestration/${name}`, import.meta.url);
  const text = readIfPresent(fileURLToPath(url), max) ?? "";
  if (createHash("sha256").update(text).digest("hex") !== sha256) deferNow(`${name} is not pinned`);
  return parseYaml(text) as YamlMap;
}

export const hasLocalCatalog = (assets: string): boolean =>
  existsSync(`${dirname(assets)}/catalog.local.yaml`);
