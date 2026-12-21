import { readFileSync } from "node:fs";

import { assets as defaultAssetsPath } from "../assets-path.ts";
import { pythonRegex } from "../parity/regex.ts";

export type StatePrefixes = Record<string, string[]>;

const unicodeAlnum = pythonRegex(String.raw`[\p{L}\p{N}]`, "u");
const whitespaceRun = pythonRegex(String.raw`\s+`);
const yamlBoolOrNull = pythonRegex(String.raw`^(?:true|false|null|~)$`, "i");
const yamlNumber = pythonRegex(String.raw`^-?[0-9]+(?:\.[0-9]+)?$`);
const legacyTerminalPrefixes = ["hecho", "finished"];
const defaultStatePrefixes: StatePrefixes = {
  "needs-owner": ["needs owner", "needs-owner", "owner decision"],
  "in-progress": ["in progress", "in-progress", "running", "review", "implementing", "queued"],
  pending: [
    "pending",
    "open",
    "opened",
    "backlog",
    "not started",
    "scheduled",
    "observing",
    "waiting",
    "ready",
  ],
  done: [
    "done",
    "closed",
    "complete",
    "completed",
    "landed",
    "merged",
    "cancelled",
    "canceled",
    "aborted",
  ],
  blocked: ["blocked", "failed", "held", "quota"],
};

function casefoldText(raw: string): string {
  return raw
    .trim()
    .replaceAll("\u017f", "s")
    .replaceAll("\u00df", "ss")
    .replaceAll("\u1e9e", "ss")
    .toLowerCase()
    .split(whitespaceRun)
    .filter(Boolean)
    .join(" ");
}

function matchesPrefix(state: string, normalized: string): boolean {
  if (normalized.length === 0 || !state.startsWith(normalized)) return false;
  const nextCodePoint = state.codePointAt(normalized.length);
  return nextCodePoint === undefined || !unicodeAlnum.test(String.fromCodePoint(nextCodePoint));
}

export function isClosedState(raw: string, customPrefixes?: StatePrefixes): boolean {
  const state = casefoldText(raw);
  if (state === "dropped") return true;
  const effective: StatePrefixes = customPrefixes
    ? { ...defaultStatePrefixes, ...customPrefixes }
    : defaultStatePrefixes;
  let bestLen = 0;
  let bestKind: string | undefined;
  for (const [kind, prefixes] of Object.entries(effective)) {
    for (const prefix of prefixes) {
      const normalized = casefoldText(prefix);
      if (matchesPrefix(state, normalized) && normalized.length > bestLen) {
        bestLen = normalized.length;
        bestKind = kind;
      }
    }
  }
  return bestKind === "done";
}

export function isGraphClosedState(raw: string, customPrefixes?: StatePrefixes): boolean {
  if (isClosedState(raw, customPrefixes)) return true;
  if (customPrefixes !== undefined) return false;
  const state = casefoldText(raw);
  return legacyTerminalPrefixes.some((prefix) => matchesPrefix(state, prefix));
}

function stripYamlComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (quote) {
      if (ch === quote && line[i - 1] !== "\\") quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTopLevel(input: string, sep: string): string[] | undefined {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = "";
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (quote) {
      if (ch === quote && input[i - 1] !== "\\") quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") {
      depth -= 1;
      if (depth < 0) return undefined;
    } else if (ch === sep && depth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  if (quote || depth !== 0) return undefined;
  parts.push(input.slice(start));
  return parts;
}

function parseYamlString(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  if (
    trimmed.startsWith("[") ||
    trimmed.startsWith("{") ||
    trimmed.includes("]") ||
    trimmed.includes("}") ||
    yamlBoolOrNull.test(trimmed) ||
    yamlNumber.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function parseFlowList(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return undefined;
  const tokens = splitTopLevel(inner, ",");
  if (!tokens) return undefined;
  const out: string[] = [];
  for (const token of tokens) {
    if (token.trim().length === 0) continue;
    const parsed = parseYamlString(token);
    if (parsed === undefined) return undefined;
    out.push(parsed);
  }
  return out.length > 0 ? out : undefined;
}

function parseFlowMapEntries(raw: string): Array<[string, string]> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return [];
  const tokens = splitTopLevel(inner, ",");
  if (!tokens) return undefined;
  const entries: Array<[string, string]> = [];
  for (const token of tokens) {
    if (token.trim().length === 0) continue;
    const colon = token.indexOf(":");
    if (colon === -1) return undefined;
    const key = parseYamlString(token.slice(0, colon));
    if (key === undefined) return undefined;
    entries.push([key, token.slice(colon + 1).trim()]);
  }
  return entries;
}

function validateStatePrefixes(candidate: StatePrefixes): StatePrefixes | undefined {
  const keys = Object.keys(candidate);
  if (keys.length === 0) return undefined;
  for (const key of keys) {
    if (!Object.hasOwn(defaultStatePrefixes, key)) return undefined;
    const prefixes = candidate[key];
    if (!prefixes || prefixes.length === 0) return undefined;
    for (const p of prefixes) {
      const cp = p.codePointAt(0);
      if (p !== p.trim() || cp === undefined || !unicodeAlnum.test(String.fromCodePoint(cp))) {
        return undefined;
      }
    }
  }
  const merged = { ...defaultStatePrefixes, ...candidate };
  const folded = Object.values(merged).flatMap((group) => group.map(casefoldText));
  return new Set(folded).size === folded.length ? candidate : undefined;
}

function parsePrefixesFlowMap(raw: string): StatePrefixes | undefined {
  const entries = parseFlowMapEntries(raw);
  if (!entries) return undefined;
  const candidate: StatePrefixes = {};
  for (const [key, value] of entries) {
    const list = parseFlowList(value);
    if (!list) return undefined;
    candidate[key] = list;
  }
  return validateStatePrefixes(candidate);
}

function parseFromFlowPreferences(raw: string): StatePrefixes | undefined {
  const prefsEntries = parseFlowMapEntries(raw);
  const boardRaw = prefsEntries?.find(([k]) => k === "board")?.[1];
  if (boardRaw === undefined) return undefined;
  const boardEntries = parseFlowMapEntries(boardRaw);
  const prefixesRaw = boardEntries?.find(([k]) => k === "state_prefixes")?.[1];
  return prefixesRaw !== undefined ? parsePrefixesFlowMap(prefixesRaw) : undefined;
}

function parseFlowSectionResult(
  raw: string,
  parser: (value: string) => StatePrefixes | undefined,
): { raw?: StatePrefixes; invalid: boolean } {
  const flow = parser(raw);
  return flow ? { raw: flow, invalid: false } : { invalid: true };
}

function parseFromFlowBoard(rest: string): { raw?: StatePrefixes; invalid: boolean } {
  const boardEntries = parseFlowMapEntries(rest);
  const prefixesRaw = boardEntries?.find(([k]) => k === "state_prefixes")?.[1];
  if (prefixesRaw === undefined) return { invalid: false };
  return parseFlowSectionResult(prefixesRaw, parsePrefixesFlowMap);
}

function applyBlockPrefixLine(
  trimmed: string,
  result: StatePrefixes,
  currentKey: string | undefined,
): { key: string | undefined; invalid: boolean } {
  if (trimmed.startsWith("- ") && currentKey !== undefined) {
    const value = parseYamlString(trimmed.slice(2));
    if (value === undefined) return { key: currentKey, invalid: true };
    (result[currentKey] ??= []).push(value);
    return { key: currentKey, invalid: false };
  }
  const colon = trimmed.indexOf(":");
  if (colon === -1) return { key: currentKey, invalid: true };
  const key = parseYamlString(trimmed.slice(0, colon));
  const rest = trimmed.slice(colon + 1).trim();
  if (key === undefined) return { key: currentKey, invalid: true };
  if (rest.length === 0) {
    result[key] = [];
    return { key, invalid: false };
  }
  const list = parseFlowList(rest);
  if (!list) return { key, invalid: true };
  result[key] = list;
  return { key, invalid: false };
}

function extractStatePrefixesBlock(yaml: string): { raw?: StatePrefixes; invalid: boolean } {
  const lines = yaml.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  let prefsIndent: number | undefined;
  let boardIndent: number | undefined;
  let prefixesIndent: number | undefined;
  let currentKey: string | undefined;
  const result: StatePrefixes = {};
  let sawPrefixes = false;

  for (const rawLine of lines) {
    const cleaned = stripYamlComment(rawLine);
    const trimmed = cleaned.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const indent = cleaned.length - cleaned.trimStart().length;

    if (prefsIndent === undefined) {
      if (indent !== 0 || !trimmed.startsWith("preferences:")) continue;
      const rest = trimmed.slice("preferences:".length).trim();
      if (rest.length > 0) return parseFlowSectionResult(rest, parseFromFlowPreferences);
      prefsIndent = 0;
    } else if (indent <= prefsIndent) {
      break;
    } else if (boardIndent === undefined) {
      if (!trimmed.startsWith("board:")) continue;
      const rest = trimmed.slice("board:".length).trim();
      if (rest.length > 0) return parseFromFlowBoard(rest);
      boardIndent = indent;
    } else if (indent <= boardIndent) {
      boardIndent = undefined;
      prefixesIndent = undefined;
      currentKey = undefined;
    } else if (prefixesIndent === undefined) {
      if (!trimmed.startsWith("state_prefixes:")) continue;
      sawPrefixes = true;
      const rest = trimmed.slice("state_prefixes:".length).trim();
      if (rest.length > 0) return parseFlowSectionResult(rest, parsePrefixesFlowMap);
      prefixesIndent = indent;
    } else if (indent <= prefixesIndent) {
      break;
    } else {
      const next = applyBlockPrefixLine(trimmed, result, currentKey);
      if (next.invalid) return { invalid: true };
      currentKey = next.key;
    }
  }
  if (!sawPrefixes) return { invalid: false };
  const valid = validateStatePrefixes(result);
  return valid ? { raw: valid, invalid: false } : { invalid: true };
}

export function readProfileStatePrefixes(assetsPath?: string): StatePrefixes | undefined {
  const target = assetsPath ?? defaultAssetsPath();
  let text: string;
  try {
    text = readFileSync(target, "utf8");
  } catch {
    return undefined;
  }
  const parsed = extractStatePrefixesBlock(text);
  return parsed.invalid ? undefined : parsed.raw;
}
