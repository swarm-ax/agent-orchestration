// Port of the assets YAML subset in skills/agent-orchestration/scripts/orch_assets_yaml.py
// (parse_assets_yaml without diagnostics). Mappings are Maps so key order and keys such as
// "__proto__" survive exactly as Python dicts keep them.
import { pythonRegex } from "../parity/regex.ts";
import { markExactInteger } from "./yaml-decimals.ts";

export type YamlValue = null | boolean | number | string | YamlValue[] | YamlMap;
export type YamlMap = Map<string, YamlValue>;
/**
 * `pythonNumerals` reads unquoted numbers as Python does: any Unicode decimal digit, and no
 * negative integer zero. Off by default: ported commands defer to Python on such spellings.
 */
export type YamlOptions = {
  pythonNumerals?: boolean;
  /** Keep integer literals outside JS’s safe range when reading Python gate inputs. */
  exactIntegers?: boolean;
  /** Sees each unquoted string key and scalar, which a caller cannot tell apart afterwards. */
  plain?: (text: string) => void;
  /** Sees each unquoted numeric literal before conversion. */
  number?: (raw: string) => void;
  /** Identifies a slot written as a decimal literal whose numeric value is an integer. */
  wholeDecimal?: (parent: object, key: string, decimal: boolean) => void;
  /** Sees the raw literal for each numeric slot before returning it. */
  numberSlot?: (parent: object, key: string, raw: string) => void;
  /** A repeated key overwrites a value, or the root ended before the last line. */
  discarded?: () => void;
  /** Every nested or root block: its first line, the line below and its indentation. */
  block?: (content: string, below: Line | undefined, indent: number) => void;
};
type Line = [indent: number, content: string];

// Python str.isspace() code points, the set str.strip() removes; all are single UTF-16 units.
const WHITESPACE =
  "\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005" +
  "\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000";
const lineBreak = pythonRegex("\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]");
const integer = pythonRegex(String.raw`^-?[0-9]+\Z`);
const decimal = pythonRegex(String.raw`^-?[0-9]+\.[0-9]+\Z`);
const flowKeyPrefix = pythonRegex(String.raw`^(?:\?\s+|(?:&\S+|!\S*)\s+)+`);
const nodePrefix = pythonRegex(String.raw`^(?:(?:&\S+|!\S+)\s+)+`);
const flowNodePrefix = pythonRegex(String.raw`^(?:(?:&\S+|!\S+)\s+)+(?=[\[{])`);
const nestedItem = pythonRegex(String.raw`^[^\s"'{\[][^:]*:(\s|$)`);
const anyDigit = pythonRegex(String.raw`\d`);
const allDigits = pythonRegex(String.raw`\d`, "g");
const unicodeInteger = pythonRegex(String.raw`^-?\d+\Z`);
const unicodeDecimal = pythonRegex(String.raw`^-?\d+\.\d+\Z`);
const indentSpaces = pythonRegex("^ +");
const closing: Record<string, string> = { "]": "[", "}": "{" };

const isSpace = (char: string | undefined): boolean =>
  char !== undefined && char !== "" && WHITESPACE.includes(char);

/** Python str.strip() / lstrip() / rstrip() as one index scan (no regex, linear time). */
function stripSides(text: string, left: boolean, right: boolean): string {
  let start = 0;
  let end = text.length;
  while (left && start < end && isSpace(text[start])) start++;
  while (right && end > start && isSpace(text[end - 1])) end--;
  return text.slice(start, end);
}

export const strip = (text: string): string => stripSides(text, true, true);

export const lstrip = (text: string): string => stripSides(text, true, false);

export const rstrip = (text: string): string => stripSides(text, false, true);

/** Python str.splitlines(): the same separators, no trailing empty line. */
export function splitLines(text: string): string[] {
  const lines = text.split(lineBreak);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Advance the quote state at text[i]: [next quote, chars consumed, unquoted char]. */
function quoteStep(
  text: string,
  i: number,
  quote: string | undefined,
): [string | undefined, number, boolean] {
  const char = text[i] ?? "";
  const escaped =
    (quote === "'" && char === "'" && text[i + 1] === "'") || (quote === '"' && char === "\\");
  if (escaped) return [quote, 2, false];
  if (quote !== undefined) return [char === quote ? undefined : quote, 1, false];
  const before = text[i - 1];
  const opens =
    `"'`.includes(char) && (i === 0 || isSpace(before) || "[{,:".includes(before ?? ""));
  return opens ? [char, 1, false] : [undefined, 1, true];
}

export function unquoted(text: string): number[] {
  const indexes: number[] = [];
  let quote: string | undefined;
  for (let i = 0; i < text.length;) {
    const [next, step, plain] = quoteStep(text, i, quote);
    if (plain) indexes.push(i);
    quote = next;
    i += step;
  }
  return indexes;
}

export function stripComment(line: string): string {
  const hash = unquoted(line).find((i) => line[i] === "#" && (i === 0 || isSpace(line[i - 1])));
  return stripSides(hash === undefined ? line : line.slice(0, hash), false, true);
}

// Each script encodes 0 to 9 contiguously from its zero, so a decimal digit's value is its
// offset in the run of digit code points, modulo 10.
function asciiDigit(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  let start = code;
  while (anyDigit.test(String.fromCodePoint(start - 1))) start--;
  return String((code - start) % 10);
}

export const asciiDigits = (text: string): string => text.replaceAll(allDigits, asciiDigit);

function scalar(raw: string, options: YamlOptions): YamlValue {
  const text = strip(raw);
  if (text === "" || text === "null" || text === "~") return null;
  const first = text[0] ?? "";
  if (`"'`.includes(first) && text.endsWith(first) && text.length > 1) return text.slice(1, -1);
  if (text === "true" || text === "false") return text === "true";
  if (options.pythonNumerals === true && (unicodeInteger.test(text) || unicodeDecimal.test(text))) {
    options.number?.(text);
    const n = Number(asciiDigits(text));
    return text.includes(".") ? n : n || 0;
  }
  if (integer.test(text) || decimal.test(text)) {
    options.number?.(text);
    return Number(text);
  }
  options.plain?.(text);
  return text;
}

export function splitFlow(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (const i of unquoted(text)) {
    const char = text[i] ?? "";
    if ("[{".includes(char)) depth++;
    else if ("]}".includes(char)) depth--;
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (strip(text.slice(start)) !== "") parts.push(text.slice(start));
  return parts;
}

export function splitKey(text: string): [string, string] {
  const colon = unquoted(text).find((i) => text[i] === ":");
  return colon === undefined ? [text, ""] : [text.slice(0, colon), text.slice(colon + 1)];
}

export function unquoteKey(raw: string, options: YamlOptions = {}): string {
  const key = strip(raw);
  const first = key[0] ?? "";
  if (key.length > 1 && `"'`.includes(first) && key.endsWith(first)) return key.slice(1, -1);
  options.plain?.(key);
  return key;
}

const flowKey = (raw: string, options: YamlOptions): string =>
  unquoteKey(strip(raw).replace(flowKeyPrefix, ""), options);
const opensFlow = (text: string): boolean => text.startsWith("[") || text.startsWith("{");

function flowPair(raw: string, options: YamlOptions): [string, string] | undefined {
  const text = strip(raw);
  if (opensFlow(text.replace(nodePrefix, ""))) return undefined;
  const [key, rest] = splitKey(text);
  return key !== text && strip(key) !== "" && (rest === "" || isSpace(rest[0]))
    ? [flowKey(key, options), rest]
    : undefined;
}

function slotted(raw: string, options: YamlOptions, parent: object, key: string): YamlValue {
  const item = value(raw, options);
  const text = strip(raw);
  if (typeof item === "number") options.numberSlot?.(parent, key, text);
  if (options.exactIntegers === true) {
    const exact =
      typeof item === "number" && !Number.isSafeInteger(item) && unicodeInteger.test(text)
        ? BigInt(asciiDigits(text))
        : undefined;
    markExactInteger(parent, key, exact);
  }
  if (options.wholeDecimal) {
    const pattern = options.pythonNumerals === true ? unicodeDecimal : decimal;
    options.wholeDecimal(
      parent,
      key,
      typeof item === "number" &&
        (Number.isInteger(item) || options.exactIntegers === true) &&
        pattern.test(text),
    );
  }
  return item;
}

function value(raw: string, options: YamlOptions): YamlValue {
  const text = strip(raw).replace(flowNodePrefix, "");
  if (text.startsWith("{") && text.endsWith("}")) {
    const map: YamlMap = new Map();
    for (const part of splitFlow(text.slice(1, -1))) {
      const [key, item] = splitKey(part);
      const name = flowKey(key, options);
      if (map.has(name)) options.discarded?.();
      map.set(name, slotted(item, options, map, name));
    }
    return map;
  }
  if (text.startsWith("[") && text.endsWith("]")) {
    const items: YamlValue[] = [];
    for (const part of splitFlow(text.slice(1, -1))) {
      const pair = flowPair(part, options);
      if (pair === undefined) items.push(slotted(part, options, items, String(items.length)));
      else {
        const map: YamlMap = new Map();
        map.set(pair[0], slotted(pair[1], options, map, pair[0]));
        items.push(map);
      }
    }
    return items;
  }
  return scalar(text, options);
}

function flowValue(content: string): string {
  const body = strip(content.startsWith("- ") ? content.slice(2) : content);
  const candidate = body.replace(nodePrefix, "");
  return opensFlow(candidate) ? candidate : strip(splitKey(body)[1]).replace(nodePrefix, "");
}

export function ownLineFlow(content: string, opening: string): boolean {
  const head = stripSides(content, true, false);
  return (
    (head.startsWith(opening) || head.startsWith("&") || head.startsWith("!")) &&
    flowValue(content).startsWith(opening)
  );
}

function flowBoundaries(lines: Line[]): number[] {
  const boundaries = lines.map(() => lines.length);
  const pending: [number, number][] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const indent = lines[i]?.[0] ?? 0;
    while (pending.length > 0 && (pending.at(-1)?.[0] ?? 0) > indent) pending.pop();
    const top = pending.at(-1);
    if (top) boundaries[i] = top[1];
    pending.push([indent, i]);
  }
  return boundaries;
}

type Frame = [opening: string, line: number | undefined];
interface FlowScan {
  frames: Frame[];
  quote: string | undefined;
  rootIndent: number;
}

interface FlowLine {
  index: number;
  indent: number;
  start: number;
  last: number;
  boundaries: number[];
  closures: Map<number, number>;
}

function scanBracket(scan: FlowScan, char: string, pos: number, line: FlowLine): void {
  if ("[{".includes(char)) {
    if (scan.frames.length === 0) scan.rootIndent = line.indent;
    scan.frames.push([char, pos === line.start ? line.index : undefined]);
  } else if ("]}".includes(char)) {
    if (scan.frames.at(-1)?.[0] !== closing[char]) {
      scan.frames = [];
      scan.quote = undefined;
      return;
    }
    const opening = scan.frames.pop()?.[1];
    const inside = opening !== undefined && line.index > opening;
    if (inside && line.index < (line.boundaries[opening] ?? 0) && pos === line.last) {
      line.closures.set(opening, line.index);
    }
  }
}

function scanFlowLine(
  scan: FlowScan,
  [indent, content]: Line,
  line: Omit<FlowLine, "indent" | "start" | "last">,
): void {
  if (scan.frames.length > 0 && indent <= scan.rootIndent) {
    scan.frames = [];
    scan.quote = undefined;
  }
  const flow = flowValue(content);
  const start = opensFlow(flow) ? content.length - flow.length : -1;
  const context = { ...line, indent, start, last: content.length - 1 };
  for (let pos = scan.frames.length > 0 ? 0 : Math.max(start, 0); pos < content.length;) {
    if (scan.frames.length === 0 && pos !== start) break;
    const [quote, step, plain] = quoteStep(content, pos, scan.quote);
    scan.quote = quote;
    if (plain) scanBracket(scan, content[pos] ?? "", pos, context);
    pos += step;
  }
}

function joinFlowLines(lines: Line[]): Line[] {
  const boundaries = flowBoundaries(lines);
  const closures = new Map<number, number>();
  const scan: FlowScan = { frames: [], quote: undefined, rootIndent: -1 };
  lines.forEach((line, index) => {
    scanFlowLine(scan, line, { index, boundaries, closures });
  });
  const joined: Line[] = [];
  for (let i = 0; i < lines.length;) {
    const end = closures.get(i) ?? i;
    const parts = lines.slice(i, end + 1).map((line) => line[1]);
    joined.push([lines[i]?.[0] ?? 0, parts.join(" ")]);
    i = end + 1;
  }
  return joined;
}

function blockList(
  lines: Line[],
  start: number,
  indent: number,
  options: YamlOptions,
): [YamlValue, number] {
  const items: YamlValue[] = [];
  let i = start;
  for (let line = lines[i]; line?.[0] === indent && line[1].startsWith("- "); line = lines[i]) {
    const body = line[1].slice(2);
    lines[i] = [indent + 2, body];
    if (nestedItem.test(body)) {
      const [item, next] = block(lines, i, indent + 2, options);
      items.push(item);
      i = next;
    } else {
      items.push(slotted(body, options, items, String(items.length)));
      i++;
    }
  }
  return [items, i];
}

function block(
  lines: Line[],
  start: number,
  indent: number,
  options: YamlOptions,
): [YamlValue, number] {
  const content = lines[start]?.[1] ?? "";
  options.block?.(content, lines[start + 1], indent);
  if (ownLineFlow(content, "[") || ownLineFlow(content, "{"))
    return [value(content, options), start + 1];
  if (content.startsWith("- ")) return blockList(lines, start, indent, options);
  const map: YamlMap = new Map();
  let i = start;
  for (let line = lines[i]; line?.[0] === indent && !line[1].startsWith("- "); line = lines[i]) {
    const [rawKey, rawValue] = splitKey(line[1]);
    const key = unquoteKey(rawKey, options);
    if (map.has(key)) options.discarded?.();
    const text = strip(rawValue);
    const next = lines[++i];
    if (options.exactIntegers === true) markExactInteger(map, key, undefined);
    if (text !== "") {
      map.set(key, slotted(text, options, map, key));
    } else if (next && (next[0] > indent || (next[0] === indent && next[1].startsWith("- ")))) {
      const [child, after] = block(lines, i, next[0], options);
      options.wholeDecimal?.(map, key, false);
      map.set(key, child);
      i = after;
    } else {
      options.wholeDecimal?.(map, key, false);
      map.set(key, null);
    }
  }
  return [map, i];
}

export function parseYaml(text: string, options: YamlOptions = {}): YamlValue {
  const raw: Line[] = [];
  for (const source of splitLines(text.startsWith("\ufeff") ? text.slice(1) : text)) {
    const line = stripComment(source);
    const content = strip(line);
    const skipped = content === "" || content.startsWith("#") || content.startsWith("%YAML ");
    if (!skipped && content !== "---" && content !== "...") {
      raw.push([line.length - line.replace(indentSpaces, "").length, content]);
    }
  }
  const lines = joinFlowLines(raw);
  const [indent, first] = lines[0] ?? [0, ""];
  if (lines.length === 0) return new Map();
  if (opensFlow(first) || (!first.startsWith("- ") && splitKey(first)[0] === first)) {
    if (lines.length > 1) options.discarded?.();
    return value(first, options);
  }
  const [result, end] = block(lines, 0, indent, options);
  if (end < lines.length) options.discarded?.();
  return result;
}
