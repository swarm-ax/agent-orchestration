// Strict minimal Codex TOML reader + Python text helpers for probe fast-tier parity.
import { pythonRegex } from "../../parity/regex.ts";

export { casefold } from "../../plan-catalog/states.ts";

const NON_PRINTABLE = pythonRegex(String.raw`[\p{C}\p{Zl}\p{Zp}\p{Zs}]`, "u");
const BARE_IDENT = pythonRegex(String.raw`^[A-Za-z0-9_-]+\Z`);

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
  tablePath: string;
  selectedProfile: string | undefined;
  rootTier: string | undefined;
  readonly profileTiers: Map<string, string>;
  readonly explicitTables: Set<string>;
  readonly definedTables: Set<string>;
  readonly scalarPaths: Set<string>;
  readonly tableKeys: Map<string, Set<string>>;
};

const isBareIdent = (s: string): boolean => BARE_IDENT.test(s);
const joinPath = (prefix: string, seg: string): string => (prefix ? `${prefix}.${seg}` : seg);

function scanTomlCode(line: string): { code: string; balanced: boolean } {
  let quote: string | undefined;
  let depth = 0;
  let end = line.length;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") {
      end = i;
      break;
    } else if (ch === "[" || ch === "{") depth++;
    else if ((ch === "]" || ch === "}") && --depth < 0) return { code: "", balanced: false };
  }
  return { code: line.slice(0, end).trim(), balanced: quote === undefined && depth === 0 };
}

function parseStringValue(raw: string): string | undefined {
  const t = raw.trim();
  const q = t[0];
  if (t.length < 2 || (q !== '"' && q !== "'") || t[t.length - 1] !== q) return undefined;
  const inner = t.slice(1, -1);
  return inner.includes(q) || inner.includes("\\") ? undefined : inner;
}

function hasTomlUnicodeEscape(raw: string): boolean {
  for (let i = 0; i < raw.length - 1; i++) {
    if (raw[i] !== "\\") continue;
    let slashes = 1;
    while (raw[i + slashes] === "\\") slashes++;
    const next = raw[i + slashes];
    if (slashes % 2 === 1 && (next === "u" || next === "U" || next === "x")) return true;
    i += slashes - 1;
  }
  return false;
}

function parseHeader(code: string): { section: Section; path: string } | undefined {
  if (!code.startsWith("[") || !code.endsWith("]") || code.startsWith("[[")) return undefined;
  const inner = code.slice(1, -1).trim();
  if (!inner || inner.includes(",")) return undefined;
  if (inner.startsWith("profiles")) {
    const after = inner.slice("profiles".length).trimStart();
    if (after === "") return { section: "other", path: "profiles" };
    if (!after.startsWith(".")) return undefined;
    const rawName = after.slice(1).trim();
    const name = parseStringValue(rawName) ?? (isBareIdent(rawName) ? rawName : undefined);
    return name === undefined
      ? undefined
      : { section: { profile: name }, path: `profiles.${JSON.stringify(name)}` };
  }
  if (inner.includes("profiles")) return undefined;
  return { section: "other", path: inner };
}

function keySet(state: State, path: string): Set<string> {
  let keys = state.tableKeys.get(path);
  if (keys === undefined) state.tableKeys.set(path, (keys = new Set()));
  return keys;
}

function applyHeader(state: State, code: string): LineStatus {
  const parsed = parseHeader(code);
  if (parsed === undefined) return "defer";
  const hasAncestor = parsed.path
    .split(".")
    .slice(0, -1)
    .some((_, i, a) => state.scalarPaths.has(a.slice(0, i + 1).join(".")));
  if (state.explicitTables.has(parsed.path) || state.scalarPaths.has(parsed.path) || hasAncestor)
    return "invalid";
  state.explicitTables.add(parsed.path);
  state.definedTables.add(parsed.path);
  state.section = parsed.section;
  state.tablePath = parsed.path;
  return "ok";
}

function applyDottedKey(state: State, parts: string[], rhs: string): LineStatus {
  if (parts.some((p) => !isBareIdent(p))) return "defer";
  let prefix = state.tablePath;
  for (const seg of parts.slice(0, -1)) {
    const next = joinPath(prefix, seg);
    if (state.scalarPaths.has(next) || state.explicitTables.has(next)) return "invalid";
    keySet(state, prefix).add(seg);
    state.definedTables.add(next);
    prefix = next;
  }
  const leaf = parts[parts.length - 1] ?? "";
  const full = joinPath(prefix, leaf);
  if (keySet(state, prefix).has(leaf) || state.definedTables.has(full)) return "invalid";
  keySet(state, prefix).add(leaf);
  state.scalarPaths.add(full);
  return parts.some((p) => p === "profiles" || p === "service_tier" || p === "profile") ||
    rhs.includes("service_tier") ||
    rhs.includes("profiles.")
    ? "defer"
    : "ok";
}

function applyAssignment(state: State, code: string): LineStatus {
  const eq = code.indexOf("=");
  if (eq <= 0) return "defer";
  const [lhs, rhs] = [code.slice(0, eq).trim(), code.slice(eq + 1).trim()];
  if (rhs === "") return "invalid";
  if (lhs.includes("."))
    return applyDottedKey(
      state,
      lhs.split(".").map((s) => s.trim()),
      rhs,
    );
  if (!isBareIdent(lhs)) return "defer";
  const full = joinPath(state.tablePath, lhs);
  const keys = keySet(state, state.tablePath);
  if (keys.has(lhs) || state.definedTables.has(full)) return "invalid";
  keys.add(lhs);
  state.scalarPaths.add(full);
  if (lhs === "service_tier" || (state.section === "root" && lhs === "profile")) {
    const value = parseStringValue(rhs);
    if (value === undefined) return "defer";
    if (state.section === "root" && lhs === "profile") state.selectedProfile = value;
    else if (state.section === "root") state.rootTier = value;
    else if (typeof state.section === "object")
      state.profileTiers.set(state.section.profile, value);
    return "ok";
  }
  return rhs.includes("service_tier") || rhs.includes("profiles.") ? "defer" : "ok";
}

/** Strictly inspect a Codex config.toml file; returns `none` on invalid TOML and `defer` on unparsed syntax. */
export function inspectCodexToml(raw: string): TomlTierResult {
  if (raw.includes('"""') || raw.includes("'''") || hasTomlUnicodeEscape(raw))
    return { kind: "defer" };
  const state: State = {
    section: "root",
    tablePath: "",
    selectedProfile: undefined,
    rootTier: undefined,
    profileTiers: new Map(),
    explicitTables: new Set(),
    definedTables: new Set(),
    scalarPaths: new Set(),
    tableKeys: new Map(),
  };
  for (const line of raw.replaceAll("\r\n", "\n").split("\n")) {
    const { code, balanced } = scanTomlCode(line);
    if (!balanced) return { kind: "defer" };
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
