// Strict small-grammar Codex TOML reader for probe fast-tier parity.
import { pythonRegex } from "../../parity/regex.ts";

const BAD_FILE_CHAR = pythonRegex(String.raw`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u00a0]`, "u");
const BARE_IDENT = pythonRegex(String.raw`^[A-Za-z0-9_-]+\Z`);
const STRICT_INT = pythonRegex(String.raw`^[+-]?(?:0|[1-9](?:_?[0-9])*)\Z`);
const STRICT_FLOAT = pythonRegex(
  String.raw`^[+-]?(?:0|[1-9](?:_?[0-9])*)\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?\Z`,
);
const LOCAL_DATE = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const UNICODE_ESCAPE = pythonRegex(String.raw`(?:^|[^\\])(?:\\\\)*\\[uUx]`);

export type TomlTierResult =
  | { readonly kind: "none" }
  | { readonly kind: "defer" }
  | { readonly kind: "value"; readonly profile: string | undefined; readonly tier: string };

type Section = "root" | "other" | { readonly profile: string };
type LineStatus = "ok" | "invalid" | "defer";
type State = {
  section: Section;
  tableSegs: readonly string[];
  selectedProfile: string | undefined;
  rootTier: string | undefined;
  readonly profileTiers: Map<string, string>;
  readonly explicitTables: Set<string>;
  readonly arrayTables: Set<string>;
  readonly dottedTables: Set<string>;
  readonly definedTables: Set<string>;
  readonly scalarPaths: Set<string>;
  readonly tableKeys: Map<string, Set<string>>;
};

const pathId = (segs: readonly string[]): string => JSON.stringify(segs);
const isIdentChar = (ch: string): boolean => BARE_IDENT.test(ch);
const isTomlWs = (ch: string | undefined): boolean => ch === " " || ch === "\t";
const skipWs = (s: string, start: number): number => {
  let i = start;
  while (i < s.length && isTomlWs(s[i])) i++;
  return i;
};
const trimWs = (s: string): string => {
  let start = 0;
  let end = s.length;
  while (start < end && isTomlWs(s[start])) start++;
  while (end > start && isTomlWs(s[end - 1])) end--;
  return s.slice(start, end);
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

function isValidLocalDate(tok: string): boolean {
  if (!LOCAL_DATE.test(tok)) return false;
  const y = Number(tok.slice(0, 4));
  const m = Number(tok.slice(5, 7));
  const d = Number(tok.slice(8, 10));
  if (y < 1 || m < 1 || m > 12 || d < 1) return false;
  const isLeap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= (days[m - 1] ?? 0);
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
  if (
    tok === "true" ||
    tok === "false" ||
    STRICT_INT.test(tok) ||
    STRICT_FLOAT.test(tok) ||
    isValidLocalDate(tok)
  )
    return { ok: true, value: null, end: j };
  return undefined;
}

// Trim only ASCII space and tab so non-ASCII whitespace is never silently discarded.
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
    else if (ch === "#") return trimWs(line.slice(0, i));
  }
  return quote === undefined ? trimWs(line) : undefined;
}

function keySet(state: State, id: string): Set<string> {
  let keys = state.tableKeys.get(id);
  if (keys === undefined) state.tableKeys.set(id, (keys = new Set()));
  return keys;
}

function hasScalarAncestor(state: State, segs: readonly string[]): boolean {
  return segs.slice(0, -1).some((_, idx) => state.scalarPaths.has(pathId(segs.slice(0, idx + 1))));
}

function recordPrefixes(state: State, segs: readonly string[]): void {
  // Record implicit ancestor prefixes in definedTables (not explicitTables) to catch overwrites.
  for (let idx = 1; idx <= segs.length; idx++) state.definedTables.add(pathId(segs.slice(0, idx)));
}

function clearDescendants(state: State, segs: readonly string[]): void {
  const id = pathId(segs);
  const prefix = `${id.slice(0, -1)},`;
  for (const set of [
    state.explicitTables,
    state.arrayTables,
    state.dottedTables,
    state.definedTables,
    state.scalarPaths,
  ]) {
    for (const key of set) if (key.startsWith(prefix)) set.delete(key);
  }
  for (const key of state.tableKeys.keys()) {
    if (key === id || key.startsWith(prefix)) state.tableKeys.delete(key);
  }
}

function applyArrayHeader(state: State, code: string): LineStatus {
  if (!code.endsWith("]]") || code.length < 5) return "defer";
  const parsed = parseKeyPath(code, 2, "]");
  if (parsed === undefined || parsed.end !== code.length - 2) return "defer";
  const segs = parsed.value;
  if (segs.includes("profiles")) return "defer";
  const id = pathId(segs);
  const definedNonArray = state.definedTables.has(id) && !state.arrayTables.has(id);
  if (
    state.explicitTables.has(id) ||
    state.dottedTables.has(id) ||
    state.scalarPaths.has(id) ||
    definedNonArray ||
    hasScalarAncestor(state, segs)
  )
    return "invalid";
  clearDescendants(state, segs);
  state.arrayTables.add(id);
  recordPrefixes(state, segs);
  state.tableSegs = segs;
  state.section = "other";
  return "ok";
}

function applyHeader(state: State, code: string): LineStatus {
  if (code.startsWith("[[")) return applyArrayHeader(state, code);
  if (!code.endsWith("]")) return "defer";
  const parsed = parseKeyPath(code, 1, "]");
  if (parsed === undefined || parsed.end !== code.length - 1) return "defer";
  const segs = parsed.value;
  if (segs.slice(1).includes("profiles") || (segs[0] === "profiles" && segs.length > 2))
    return "defer";
  const id = pathId(segs);
  if (
    state.explicitTables.has(id) ||
    state.arrayTables.has(id) ||
    state.dottedTables.has(id) ||
    state.scalarPaths.has(id) ||
    hasScalarAncestor(state, segs)
  )
    return "invalid";
  state.explicitTables.add(id);
  recordPrefixes(state, segs);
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
    if (
      state.scalarPaths.has(nextId) ||
      state.explicitTables.has(nextId) ||
      state.arrayTables.has(nextId)
    )
      return "invalid";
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

/** A date-shaped value that is no date, such as year 0000, fails the whole file in `tomllib`. */
const unreadStatus = (value: string): LineStatus => (LOCAL_DATE.test(value) ? "invalid" : "defer");

function applyAssignment(state: State, code: string): LineStatus {
  const key = parseKeyPath(code, 0, "=");
  if (key === undefined) return "defer";
  const rhsStart = skipWs(code, key.end + 1);
  if (rhsStart >= code.length) return "invalid";
  const parts = key.value;
  if (recordKeyPath(state, parts) === "invalid") return "invalid";
  // Defer any assignment directly under [profiles] (e.g. a = {service_tier = "priority"}).
  if (state.tableSegs.length === 1 && state.tableSegs[0] === "profiles") return "defer";
  if (parts.length > 1) return "defer";
  const val = parseValue(code, rhsStart);
  if (val === undefined || skipWs(code, val.end) !== code.length)
    return unreadStatus(code.slice(rhsStart));
  const name = parts[0] ?? "";
  if (name === "service_tier" || (state.section === "root" && name === "profile")) {
    if (val.value === null) return "defer";
    if (state.section === "root" && name === "profile") state.selectedProfile = val.value;
    else if (state.section === "root") state.rootTier = val.value;
    else if (typeof state.section === "object")
      state.profileTiers.set(state.section.profile, val.value);
    return "ok";
  }
  return state.section === "root" && name === "profiles" ? "defer" : "ok";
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
    arrayTables: new Set(),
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
  return {
    kind: "value",
    profile: profileTier !== undefined ? sel : undefined,
    tier,
  };
}
