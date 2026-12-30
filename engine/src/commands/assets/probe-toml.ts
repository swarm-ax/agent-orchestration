// Strict small-grammar Codex TOML reader + Python text helpers for probe fast-tier parity.
import { pythonRegex } from "../../parity/regex.ts";

export { casefold } from "../../plan-catalog/states.ts";

const NON_PRINTABLE = pythonRegex(String.raw`[\p{C}\p{Zl}\p{Zp}\p{Zs}]`, "u");
const BAD_FILE_CHAR = pythonRegex(String.raw`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u00a0]`, "u");
const BARE_IDENT = pythonRegex(String.raw`^[A-Za-z0-9_-]+\Z`);
const STRICT_INT = pythonRegex(String.raw`^[+-]?(?:0|[1-9][0-9]*)\Z`);
const UNICODE_ESCAPE = pythonRegex(String.raw`(?:^|[^\\])(?:\\\\)*\\[uUx]`);

export function isPyPrintable(text: string): boolean {
  for (const ch of text) if (ch !== " " && NON_PRINTABLE.test(ch)) return false;
  return true;
}

export function pyAsciiInner(text: string): string {
  const dbl = text.includes("'") && !text.includes('"');
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === "\\" || ch === "\t" || ch === "\n" || ch === "\r")
      out += { "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r" }[ch];
    else if ((ch === "'" && !dbl) || (ch === '"' && dbl)) out += `\\${ch}`;
    else if (cp < 0x20 || (cp >= 0x7f && cp <= 0xff))
      out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else if (cp <= 0x7e) out += ch;
    else
      out +=
        cp <= 0xffff
          ? `\\u${cp.toString(16).padStart(4, "0")}`
          : `\\U${cp.toString(16).padStart(8, "0")}`;
  }
  return out;
}

export const pyShown = (text: string, n: number): string =>
  text.length <= n ? text : `${text.slice(0, n - 1)}…`;

export type TomlTierResult =
  | { readonly kind: "none" }
  | { readonly kind: "defer" }
  | { readonly kind: "value"; readonly field: string; readonly tier: string };

type Section = "root" | "other" | { readonly profile: string };
type LineStatus = "ok" | "invalid" | "defer";
type State = {
  section: Section;
  tableSegs: readonly string[];
  selectedProfile: string | undefined;
  rootTier: string | undefined;
  readonly profileTiers: Map<string, string>;
  readonly explicitTables: Set<string>;
  readonly dottedTables: Set<string>;
  readonly definedTables: Set<string>;
  readonly scalarPaths: Set<string>;
  readonly tableKeys: Map<string, Set<string>>;
};

const pathId = (segs: readonly string[]): string => JSON.stringify(segs);
const isIdentChar = (ch: string): boolean => BARE_IDENT.test(ch);
const skipWs = (s: string, start: number): number => {
  let i = start;
  while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
  return i;
};

type ParseRes<T> = { readonly ok: true; readonly value: T; readonly end: number } | undefined;

function parseBasicString(s: string, start: number): ParseRes<string> {
  if (s[start] !== '"') return undefined;
  let out = "";
  for (let i = start + 1; i < s.length; i++) {
    const ch = s[i] ?? "";
    if (ch === '"') return { ok: true, value: out, end: i + 1 };
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const esc = s[++i];
    if (esc === '"') out += '"';
    else if (esc === "\\") out += "\\";
    else if (esc === "b") out += "\b";
    else if (esc === "f") out += "\f";
    else if (esc === "n") out += "\n";
    else if (esc === "r") out += "\r";
    else if (esc === "t") out += "\t";
    else return undefined;
  }
  return undefined;
}

function parseLiteralString(s: string, start: number): ParseRes<string> {
  if (s[start] !== "'") return undefined;
  const end = s.indexOf("'", start + 1);
  return end < 0 ? undefined : { ok: true, value: s.slice(start + 1, end), end: end + 1 };
}

function parseKeySegment(s: string, start: number): ParseRes<string> {
  const i = skipWs(s, start);
  if (s[i] === '"') return parseBasicString(s, i);
  if (s[i] === "'") return parseLiteralString(s, i);
  let j = i;
  while (j < s.length && isIdentChar(s[j] ?? "")) j++;
  return j > i ? { ok: true, value: s.slice(i, j), end: j } : undefined;
}

function parseKeyPath(s: string, start: number, stopChars: string): ParseRes<string[]> {
  const segs: string[] = [];
  let i = start;
  while (i < s.length) {
    const seg = parseKeySegment(s, i);
    if (seg === undefined) return undefined;
    segs.push(seg.value);
    i = skipWs(s, seg.end);
    if (s[i] === ".") {
      i++;
      continue;
    }
    return i < s.length && stopChars.includes(s[i] ?? "")
      ? { ok: true, value: segs, end: i }
      : undefined;
  }
  return undefined;
}

function parseArray(s: string, start: number): ParseRes<null> {
  let i = skipWs(s, start + 1);
  if (s[i] === "]") return { ok: true, value: null, end: i + 1 };
  while (i < s.length) {
    const elem = parseValue(s, i);
    if (elem === undefined) return undefined;
    i = skipWs(s, elem.end);
    if (s[i] === "]") return { ok: true, value: null, end: i + 1 };
    if (s[i] !== ",") return undefined;
    i = skipWs(s, i + 1);
    if (s[i] === "]") return { ok: true, value: null, end: i + 1 };
  }
  return undefined;
}

function parseInlineTable(s: string, start: number): ParseRes<null> {
  const seen = new Set<string>();
  let i = skipWs(s, start + 1);
  if (s[i] === "}") return { ok: true, value: null, end: i + 1 };
  while (i < s.length) {
    const key = parseKeySegment(s, i);
    if (key === undefined) return undefined;
    i = skipWs(s, key.end);
    if (s[i] !== "=" || seen.has(key.value)) return undefined;
    seen.add(key.value);
    const val = parseValue(s, i + 1);
    if (val === undefined) return undefined;
    i = skipWs(s, val.end);
    if (s[i] === "}") return { ok: true, value: null, end: i + 1 };
    if (s[i] !== ",") return undefined;
    i = skipWs(s, i + 1);
  }
  return undefined;
}

function parseValue(s: string, start: number): ParseRes<string | null> {
  const i = skipWs(s, start);
  const ch = s[i];
  if (ch === '"') return parseBasicString(s, i);
  if (ch === "'") return parseLiteralString(s, i);
  if (ch === "[") return parseArray(s, i);
  if (ch === "{") return parseInlineTable(s, i);
  let j = i;
  while (j < s.length && !",]} \t".includes(s[j] ?? "")) j++;
  const tok = s.slice(i, j);
  if (tok === "true" || tok === "false" || STRICT_INT.test(tok))
    return { ok: true, value: null, end: j };
  return undefined;
}

function stripComment(line: string): string | undefined {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i).trim();
  }
  return quote === undefined ? line.trim() : undefined;
}

function keySet(state: State, id: string): Set<string> {
  let keys = state.tableKeys.get(id);
  if (keys === undefined) state.tableKeys.set(id, (keys = new Set()));
  return keys;
}

function applyHeader(state: State, code: string): LineStatus {
  if (!code.endsWith("]") || code.startsWith("[[")) return "defer";
  const parsed = parseKeyPath(code, 1, "]");
  if (parsed === undefined || parsed.end !== code.length - 1) return "defer";
  const segs = parsed.value;
  if (segs.slice(1).includes("profiles") || (segs[0] === "profiles" && segs.length > 2))
    return "defer";
  const id = pathId(segs);
  const hasScalarAncestor = segs
    .slice(0, -1)
    .some((_, idx) => state.scalarPaths.has(pathId(segs.slice(0, idx + 1))));
  if (
    state.explicitTables.has(id) ||
    state.dottedTables.has(id) ||
    state.scalarPaths.has(id) ||
    hasScalarAncestor
  )
    return "invalid";
  state.explicitTables.add(id);
  state.definedTables.add(id);
  state.tableSegs = segs;
  state.section =
    segs[0] === "profiles" && segs.length === 2 ? { profile: segs[1] ?? "" } : "other";
  return "ok";
}

function recordKeyPath(state: State, parts: readonly string[]): LineStatus {
  let segs = state.tableSegs;
  for (const seg of parts.slice(0, -1)) {
    const next = [...segs, seg];
    const nextId = pathId(next);
    if (state.scalarPaths.has(nextId) || state.explicitTables.has(nextId)) return "invalid";
    keySet(state, pathId(segs)).add(seg);
    state.definedTables.add(nextId);
    state.dottedTables.add(nextId);
    segs = next;
  }
  const leaf = parts[parts.length - 1] ?? "";
  const fullId = pathId([...segs, leaf]);
  const keys = keySet(state, pathId(segs));
  if (keys.has(leaf) || state.definedTables.has(fullId)) return "invalid";
  keys.add(leaf);
  state.scalarPaths.add(fullId);
  return "ok";
}

function applyAssignment(state: State, code: string): LineStatus {
  const key = parseKeyPath(code, 0, "=");
  if (key === undefined) return "defer";
  const rhsStart = skipWs(code, key.end + 1);
  if (rhsStart >= code.length) return "invalid";
  const parts = key.value;
  if (recordKeyPath(state, parts) === "invalid") return "invalid";
  if (parts.length > 1) return "defer";
  const val = parseValue(code, rhsStart);
  if (val === undefined || skipWs(code, val.end) !== code.length) return "defer";
  const name = parts[0] ?? "";
  if (name === "service_tier" || (state.section === "root" && name === "profile")) {
    if (val.value === null) return "defer";
    if (state.section === "root" && name === "profile") state.selectedProfile = val.value;
    else if (state.section === "root") state.rootTier = val.value;
    else if (typeof state.section === "object")
      state.profileTiers.set(state.section.profile, val.value);
    return "ok";
  }
  return name === "profiles" || name === "profile" ? "defer" : "ok";
}

function hasLoneCr(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) if (raw[i] === "\r" && raw[i + 1] !== "\n") return true;
  return false;
}

/** Strictly inspect a Codex config.toml file; returns `none` on invalid TOML and `defer` outside the strict grammar. */
export function inspectCodexToml(raw: string): TomlTierResult {
  if (
    raw.startsWith("\uFEFF") ||
    hasLoneCr(raw) ||
    BAD_FILE_CHAR.test(raw) ||
    raw.includes('"""') ||
    raw.includes("'''") ||
    UNICODE_ESCAPE.test(raw)
  )
    return { kind: "defer" };
  const state: State = {
    section: "root",
    tableSegs: [],
    selectedProfile: undefined,
    rootTier: undefined,
    profileTiers: new Map(),
    explicitTables: new Set(),
    dottedTables: new Set(),
    definedTables: new Set(),
    scalarPaths: new Set(),
    tableKeys: new Map(),
  };
  for (const line of raw.replaceAll("\r\n", "\n").split("\n")) {
    const code = stripComment(line);
    if (code === undefined) return { kind: "defer" };
    if (!code) continue;
    const status = code.startsWith("[") ? applyHeader(state, code) : applyAssignment(state, code);
    if (status !== "ok") return status === "invalid" ? { kind: "none" } : { kind: "defer" };
  }
  const sel = state.selectedProfile;
  const profileTier = sel !== undefined ? state.profileTiers.get(sel) : undefined;
  const tier = profileTier ?? state.rootTier;
  if (tier === undefined) return { kind: "none" };
  const field =
    profileTier !== undefined && sel !== undefined
      ? `profiles.${pyShown(isPyPrintable(sel) ? sel : pyAsciiInner(sel), 50)}.service_tier`
      : "service_tier";
  return { kind: "value", field, tier };
}
