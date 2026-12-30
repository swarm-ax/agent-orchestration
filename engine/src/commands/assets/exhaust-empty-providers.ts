// Normalize a verified top-level `providers: []` line to block form for native `exhaust`.
import { parseYaml, splitLines, stripComment } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";

const EMPTY_PROVIDERS = pythonRegex(String.raw`^(providers:\s*)\[\s*\](\s*(?:#.*)?)\Z`);
const TOP_PROVIDERS = pythonRegex(String.raw`^providers:`);
const BLOCK_SCALAR = pythonRegex(String.raw`(?:^|:\s*|-\s+)[|>][+-]?\d*(?:\s|$)`);
const OPENING_BEFORE = " \t[{,:";

function hasUnclosedQuote(code: string): boolean {
  let quote: string | undefined;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i] ?? "";
    const esc =
      (quote === "'" && ch === "'" && code[i + 1] === "'") || (quote === '"' && ch === "\\");
    if (esc) {
      i++;
      continue;
    }
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      continue;
    }
    const opens =
      (ch === '"' || ch === "'") && (i === 0 || OPENING_BEFORE.includes(code[i - 1] ?? ""));
    if (opens) quote = ch;
  }
  return quote !== undefined;
}

function hasUnsafePrefix(lines: readonly string[], before: number): boolean {
  for (let i = 0; i < before; i++) {
    const code = stripComment(lines[i] ?? "");
    if (hasUnclosedQuote(code) || BLOCK_SCALAR.test(code)) return true;
  }
  return false;
}

function isParsedEmptyProviders(content: string): boolean {
  const state = { discarded: false };
  const parsed = parseYaml(content, {
    discarded: () => {
      state.discarded = true;
    },
  });
  if (state.discarded || !(parsed instanceof Map)) return false;
  const providers = parsed.get("providers");
  return Array.isArray(providers) && providers.length === 0;
}

/**
 * Convert a single verified top-level `providers: []` line (with optional trailing comment)
 * to block form (`providers: `) matching Python `edit_provider`.
 * Returns `content` untouched when no candidate exists or when the document is ambiguous
 * (multiline quotes, block scalars, duplicate `providers:` keys, or parser discards).
 */
export function normalizeEmptyProviders(content: string | undefined): string | undefined {
  if (content === undefined || content.includes("\ufeff") || content.includes("\r")) {
    return content;
  }
  const lines = splitLines(content);
  const candidates: number[] = [];
  let topProviders = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (TOP_PROVIDERS.test(line)) topProviders++;
    if (EMPTY_PROVIDERS.test(line)) candidates.push(i);
  }
  if (candidates.length !== 1 || topProviders !== 1) return content;
  const emptyIdx = candidates[0] ?? 0;
  if (hasUnsafePrefix(lines, emptyIdx) || !isParsedEmptyProviders(content)) return content;
  const match = EMPTY_PROVIDERS.exec(lines[emptyIdx] ?? "");
  if (match === null) return content;
  const next = [...lines];
  next[emptyIdx] = `${match[1] ?? ""}${match[2] ?? ""}`;
  return next.join("\n") + (content.endsWith("\n") ? "\n" : "");
}
