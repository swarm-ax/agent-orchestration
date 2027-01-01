// TOML 1.0 for _configured_codex_tier. Only strings and table membership matter,
// but any syntax error anywhere invalidates the entire account setting.
import { pythonRegex } from "../../parity/regex.ts";

export type TomlTierResult =
  | { readonly kind: "none" }
  | { readonly kind: "defer" }
  | { readonly kind: "value"; readonly profile: string | undefined; readonly tier: string };

const BAD_CHAR = pythonRegex(String.raw`[\x00-\x08\x0b-\x1f\x7f]`);
const BARE = pythonRegex(String.raw`^[A-Za-z0-9_-]\Z`);
const HEX = pythonRegex(String.raw`^[0-9a-fA-F]+\Z`);
const NUMBER = pythonRegex(
  String.raw`^(?:[+-]?(?:inf|nan|(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?)|0x[0-9a-fA-F](?:_?[0-9a-fA-F])*|0b[01](?:_?[01])*|0o[0-7](?:_?[0-7])*)\Z`,
);
const DATE = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const TIME = String.raw`(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?`;
const LOCAL = pythonRegex(`^${TIME}\\Z`);
const CLOCK = pythonRegex(`^[Tt ]${TIME}(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?\\Z`);

type Cursor = { text: string; pos: number; section: number };
class InvalidToml extends Error {}
class UncertainDepth extends Error {}

function take(c: Cursor, token: string): boolean {
  if (!c.text.startsWith(token, c.pos)) return false;
  c.pos += token.length;
  return true;
}

function requireToken(c: Cursor, token: string): void {
  if (!take(c, token)) throw new InvalidToml();
}

function spaces(c: Cursor): void {
  while (c.text[c.pos] === " " || c.text[c.pos] === "\t") c.pos++;
}

function comment(c: Cursor): void {
  if (!take(c, "#")) return;
  const end = c.text.indexOf("\n", c.pos);
  c.pos = end < 0 ? c.text.length : end;
}

function lines(c: Cursor): void {
  do {
    spaces(c);
    comment(c);
  } while (take(c, "\n"));
}

function escapeChar(c: Cursor, multi: boolean): string {
  const ch = c.text[c.pos] ?? "";
  if (multi && (ch === " " || ch === "\t" || ch === "\n")) {
    spaces(c);
    requireToken(c, "\n");
    do spaces(c);
    while (take(c, "\n"));
    return "";
  }
  c.pos++;
  if (ch === "u" || ch === "U") {
    const width = ch === "u" ? 4 : 8;
    const hex = c.text.slice(c.pos, c.pos + width);
    if (hex.length !== width || !HEX.test(hex)) throw new InvalidToml();
    c.pos += width;
    const n = Number.parseInt(hex, 16);
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) throw new InvalidToml();
    return String.fromCodePoint(n);
  }
  const i = 'bfnrt"\\'.indexOf(ch);
  if (i < 0 || !ch) throw new InvalidToml();
  return '\b\f\n\r\t"\\'[i] ?? "";
}

function quoted(c: Cursor, quote: string, allowMulti: boolean): string {
  c.pos++;
  const multi = allowMulti && take(c, quote + quote);
  if (multi) take(c, "\n");
  const end = multi ? quote.repeat(3) : quote;
  let out = "";
  while (c.pos < c.text.length) {
    if (take(c, end)) {
      // A fourth or fifth delimiter belongs to the value.
      if (multi && take(c, quote)) out += take(c, quote) ? quote + quote : quote;
      return out;
    }
    const ch = c.text[c.pos++] ?? "";
    if (!multi && ch === "\n") throw new InvalidToml();
    out += ch === "\\" && quote === '"' ? escapeChar(c, multi) : ch;
  }
  throw new InvalidToml();
}

function key(c: Cursor): string {
  spaces(c);
  const ch = c.text[c.pos];
  if (ch === '"' || ch === "'") return quoted(c, ch, false);
  const start = c.pos;
  while (BARE.test(c.text[c.pos] ?? "")) c.pos++;
  if (c.pos === start) throw new InvalidToml();
  return c.text.slice(start, c.pos);
}

function tokenEnd(c: Cursor): void {
  while (c.pos < c.text.length && !",]}# \t\n".includes(c.text[c.pos] ?? "")) c.pos++;
}

function validNumber(token: string): boolean {
  if (!NUMBER.test(token)) return false;
  // tomllib uses int() for decimal integers (CPython's default digit limit).
  if (
    token.length <= 4300 ||
    token.startsWith("0") ||
    token.includes(".") ||
    token.includes("e") ||
    token.includes("E")
  )
    return true;
  return token.replaceAll("_", "").replace("+", "").replace("-", "").length <= 4300;
}

function scalar(c: Cursor): void {
  const start = c.pos;
  tokenEnd(c);
  let token = c.text.slice(start, c.pos);
  if (token === "true" || token === "false" || LOCAL.test(token) || validNumber(token)) return;
  if (!DATE.test(token.slice(0, 10))) throw new InvalidToml();
  if (
    token.length === 10 &&
    c.text[c.pos] === " " &&
    LOCAL.test(c.text.slice(c.pos + 1, c.pos + 9))
  ) {
    c.pos++;
    tokenEnd(c);
    token = c.text.slice(start, c.pos);
  }
  if (token.length > 10 && !CLOCK.test(token.slice(10))) throw new InvalidToml();
  const y = Number(token.slice(0, 4));
  const m = Number(token.slice(5, 7));
  const d = Number(token.slice(8, 10));
  const isLeap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (!y || !d || d > (days[m - 1] ?? 0)) throw new InvalidToml();
}

// Array tables retain only the latest element for subsequent child headers.
// Inline tables remain readable but closed to all later assignments.
type Entry = {
  kind: "implicit" | "explicit" | "array" | "inline" | "scalar" | "dotted";
  section: number;
  fields: Map<string, Entry>;
  text: string | undefined;
};
function entry(kind: Entry["kind"], section: number, text?: string): Entry {
  return { kind, section, fields: new Map(), text };
}

function path(c: Cursor, table: Entry, isHeader: boolean): { parent: Entry; name: string } {
  let parent = table;
  for (;;) {
    const name = key(c);
    spaces(c);
    if (!take(c, ".")) return { parent, name };
    let child = parent.fields.get(name);
    if (child === undefined) {
      child = entry("implicit", c.section);
      parent.fields.set(name, child);
    }
    if (child.kind === "scalar" || child.kind === "inline") throw new InvalidToml();
    if (!isHeader) {
      // Dotted keys can share a prefix only within the same table section.
      if (child.kind !== "implicit" && !(child.kind === "dotted" && child.section === c.section))
        throw new InvalidToml();
      child.kind = "dotted";
      child.section = c.section;
    }
    parent = child;
  }
}

function header(c: Cursor, root: Entry): Entry {
  c.section++;
  const array = take(c, "[");
  const { parent, name } = path(c, root, true);
  requireToken(c, array ? "]]" : "]");
  const old = parent.fields.get(name);
  if (old !== undefined && old.kind !== (array ? "array" : "implicit")) throw new InvalidToml();
  const table = !array && old !== undefined ? old : entry("explicit", c.section);
  table.kind = array ? "array" : "explicit";
  parent.fields.set(name, table);
  return table;
}

function assignment(c: Cursor, table: Entry, depth: number): void {
  const { parent, name } = path(c, table, false);
  if (parent.fields.has(name)) throw new InvalidToml();
  requireToken(c, "=");
  spaces(c);
  parent.fields.set(name, value(c, depth));
}

function value(c: Cursor, depth: number): Entry {
  // Python's remaining recursion budget depends on the calling stack.
  if (depth > 950) throw new UncertainDepth();
  const ch = c.text[c.pos];
  if (ch === '"' || ch === "'") return entry("scalar", c.section, quoted(c, ch, true));
  if (take(c, "{")) {
    const table = entry("inline", c.section);
    spaces(c);
    if (take(c, "}")) return table;
    do {
      assignment(c, table, depth + 3);
      spaces(c);
    } while (take(c, ","));
    requireToken(c, "}");
    return table;
  }
  if (take(c, "[")) {
    lines(c);
    while (!take(c, "]")) {
      value(c, depth + 2);
      lines(c);
      if (take(c, "]")) break;
      requireToken(c, ",");
      lines(c);
    }
  } else scalar(c);
  return entry("scalar", c.section);
}

export function inspectCodexToml(raw: string): TomlTierResult {
  const c = { text: raw.replaceAll("\r\n", "\n"), pos: 0, section: 0 };
  if (BAD_CHAR.test(c.text)) return { kind: "none" };
  const root = entry("explicit", 0);
  let table = root;
  try {
    lines(c);
    while (c.pos < c.text.length) {
      if (take(c, "[")) table = header(c, root);
      else assignment(c, table, 0);
      spaces(c);
      comment(c);
      if (c.pos < c.text.length) requireToken(c, "\n");
      lines(c);
    }
  } catch (error) {
    if (error instanceof InvalidToml) return { kind: "none" };
    if (error instanceof UncertainDepth) return { kind: "defer" };
    throw error;
  }
  const profile = root.fields.get("profile")?.text;
  const profiles = root.fields.get("profiles");
  if (profile !== undefined && profiles?.kind !== "array") {
    const selected = profiles?.fields.get(profile);
    if (
      selected !== undefined &&
      selected.kind !== "array" &&
      selected.fields.has("service_tier")
    ) {
      const tier = selected.fields.get("service_tier")?.text;
      if (tier === undefined) return { kind: "none" };
      return { kind: "value", profile, tier };
    }
  }
  const tier = root.fields.get("service_tier")?.text;
  if (tier === undefined) return { kind: "none" };
  return { kind: "value", profile: undefined, tier };
}
