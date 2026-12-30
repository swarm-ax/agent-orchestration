// Strict top-level YAML scan for `exhaust` `providers:` normalization and flow classification (#3235).
import { parseAssets, type AssetsLoad } from "../../core/assets.ts";
import { splitKey, splitLines, strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";

export { splitLines, type YamlMap, type YamlValue };

const EMPTY_PROVIDERS = pythonRegex(String.raw`^providers:\s*\[\s*\]\s*(?:#.*)?\Z`);
const EMPTY_BRACKETS = pythonRegex(String.raw`\[\s*\]`);
export const FLOW_PROVIDERS: RegExp = pythonRegex(String.raw`^providers:\s*\S`);
const QUOTED_PROVIDERS = pythonRegex(String.raw`^['"]providers['"]\s*:`);

export type ProvidersScan =
  | { readonly safe: false }
  | {
      readonly safe: true;
      readonly count: number;
      readonly emptyCount: number;
      readonly hasNonEmptyFlow: boolean;
    };

export const parseScannedAssets = (text: string, plain?: (text: string) => void): AssetsLoad =>
  parseAssets(text, "<assets>", plain);

function stepQuoted(line: string, i: number, quote: string): readonly [string | undefined, number] {
  const ch = line[i] ?? "";
  const esc =
    (quote === "'" && ch === "'" && line[i + 1] === "'") || (quote === '"' && ch === "\\");
  if (esc) return [quote, 2];
  return [ch === quote ? undefined : quote, 1];
}

function stepFlowDepth(ch: string, depth: number): number | undefined {
  if (ch === "[" || ch === "{") return depth + 1;
  if (ch === "]" || ch === "}") return depth > 0 ? depth - 1 : undefined;
  return depth;
}

function scanYamlLine(
  line: string,
): { readonly safe: false } | { readonly safe: true; readonly code: string } {
  let quote: string | undefined;
  let depth = 0;
  let codeEnd = line.length;
  for (let i = 0; i < line.length;) {
    if (quote !== undefined) {
      const [next, step] = stepQuoted(line, i, quote);
      quote = next;
      i += step;
      continue;
    }
    const ch = line[i] ?? "";
    const prev = line[i - 1];
    const prevSpace = i === 0 || prev === " " || prev === "\t";
    if (ch === "#" && prevSpace) {
      codeEnd = i;
      break;
    }
    if ((ch === '"' || ch === "'") && (prevSpace || "[{,:".includes(prev ?? ""))) {
      quote = ch;
    } else if (ch === '"') {
      return { safe: false };
    } else {
      const nextDepth = stepFlowDepth(ch, depth);
      if (nextDepth === undefined) return { safe: false };
      depth = nextDepth;
    }
    i += 1;
  }
  return quote !== undefined || depth !== 0
    ? { safe: false }
    : { safe: true, code: line.slice(0, codeEnd).trimEnd() };
}

function isBlockScalarLine(code: string): boolean {
  const trimmed = strip(code);
  const body = trimmed.startsWith("- ") ? strip(trimmed.slice(2)) : trimmed;
  if (body.startsWith("|") || body.startsWith(">")) return true;
  const [key, rest] = splitKey(body);
  if (key === body) return false;
  const value = strip(rest);
  return value.startsWith("|") || value.startsWith(">");
}

function isUnsafeRootLine(code: string): boolean {
  if (code === "---" || code === "..." || code.startsWith("%") || code.startsWith("- "))
    return true;
  const [rawKey, rawVal] = splitKey(code);
  if (rawKey === code) return true;
  if (rawVal !== "" && rawVal[0] !== " " && rawVal[0] !== "\t") return true;
  return QUOTED_PROVIDERS.test(code);
}

/** Reject multiline strings, block scalars, open flow brackets, and duplicate/shadowed keys. */
export function scanProvidersLayout(text: string): ProvidersScan {
  if (text.includes("\ufeff") || text.includes("\r")) return { safe: false };
  let count = 0;
  let emptyCount = 0;
  let hasNonEmptyFlow = false;
  for (const raw of splitLines(text)) {
    if (raw.startsWith("\t")) return { safe: false };
    const line = scanYamlLine(raw);
    if (!line.safe) return { safe: false };
    if (line.code === "" || strip(line.code) === "") continue;
    if (isBlockScalarLine(line.code)) return { safe: false };
    if (raw.startsWith(" ")) continue;
    if (isUnsafeRootLine(line.code)) return { safe: false };
    const [rawKey] = splitKey(line.code);
    if (strip(rawKey) === "providers") {
      if (rawKey !== "providers") return { safe: false };
      count += 1;
      if (count > 1) return { safe: false };
      if (EMPTY_PROVIDERS.test(line.code)) emptyCount += 1;
      else if (FLOW_PROVIDERS.test(line.code)) hasNonEmptyFlow = true;
    }
  }
  const dup = { found: false };
  const loaded = parseAssets(text, "<assets>", undefined, false, false, {
    discarded: () => {
      dup.found = true;
    },
  });
  if (!loaded.ok || dup.found) return { safe: false };
  return { safe: true, count, emptyCount, hasNonEmptyFlow };
}

/** Convert a single unambiguous top-level `providers: []` line to block form like Python. */
export function normalizeEmptyProviders(text: string | undefined): string | undefined {
  if (text === undefined) return text;
  const scan = scanProvidersLayout(text);
  if (!scan.safe || scan.emptyCount !== 1) return text;
  let replaced = false;
  return text
    .split("\n")
    .map((line) => {
      if (replaced || !EMPTY_PROVIDERS.test(line)) return line;
      replaced = true;
      return line.replace(EMPTY_BRACKETS, "");
    })
    .join("\n");
}
