import { readFileSync } from "node:fs";

import { assets as defaultAssetsPath } from "../assets-path.ts";
import { pythonRegex } from "../parity/regex.ts";

export type StatePrefixes = Record<string, string[]>;

const unicodeAlnum = pythonRegex(String.raw`[\p{L}\p{N}]`, "u");
const whitespaceRun = pythonRegex(String.raw`\s+`);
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
    .toLowerCase()
    .split(whitespaceRun)
    .filter(Boolean)
    .join(" ");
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
      if (normalized.length === 0 || !state.startsWith(normalized)) continue;
      const nextCodePoint = state.codePointAt(normalized.length);
      const hasAlnumNext =
        nextCodePoint !== undefined && unicodeAlnum.test(String.fromCodePoint(nextCodePoint));
      if (!hasAlnumNext && normalized.length > bestLen) {
        bestLen = normalized.length;
        bestKind = kind;
      }
    }
  }
  return bestKind === "done";
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseInlineList(value: string): string[] | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return [];
  return inner
    .split(",")
    .map(unquoteYaml)
    .filter((entry) => entry.length > 0);
}

function stripYamlComment(line: string): string {
  const hash = line.indexOf(" #");
  return hash === -1 ? line : line.slice(0, hash);
}

function applyPrefixEntry(
  trimmed: string,
  result: StatePrefixes,
  currentKey: string | undefined,
): string | undefined {
  if (trimmed.startsWith("- ") && currentKey !== undefined) {
    const value = unquoteYaml(trimmed.slice(2));
    if (value.length > 0) (result[currentKey] ??= []).push(value);
    return currentKey;
  }
  const colon = trimmed.indexOf(":");
  if (colon === -1) return currentKey;
  const key = unquoteYaml(trimmed.slice(0, colon));
  result[key] = parseInlineList(trimmed.slice(colon + 1)) ?? [];
  return key;
}

function parseStatePrefixesBlock(yaml: string): StatePrefixes | undefined {
  const lines = yaml.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  let prefsIndent: number | undefined;
  let boardIndent: number | undefined;
  let prefixesIndent: number | undefined;
  let currentKey: string | undefined;
  const result: StatePrefixes = {};

  for (const rawLine of lines) {
    const cleaned = stripYamlComment(rawLine);
    const trimmed = cleaned.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const indent = cleaned.length - cleaned.trimStart().length;

    if (prefsIndent === undefined) {
      if (indent === 0 && trimmed === "preferences:") prefsIndent = 0;
      continue;
    }
    if (indent <= prefsIndent) break;
    if (boardIndent === undefined) {
      if (trimmed === "board:") boardIndent = indent;
      continue;
    }
    if (indent <= boardIndent) {
      boardIndent = undefined;
      prefixesIndent = undefined;
      currentKey = undefined;
      continue;
    }
    if (prefixesIndent === undefined) {
      if (trimmed === "state_prefixes:") prefixesIndent = indent;
      continue;
    }
    if (indent <= prefixesIndent) break;
    currentKey = applyPrefixEntry(trimmed, result, currentKey);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function readProfileStatePrefixes(assetsPath?: string): StatePrefixes | undefined {
  const target = assetsPath ?? defaultAssetsPath();
  let text: string;
  try {
    text = readFileSync(target, "utf8");
  } catch {
    return undefined;
  }
  return parseStatePrefixesBlock(text);
}
