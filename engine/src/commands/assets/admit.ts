// Admission and defer checks for native assets.yaml line-editing primitives (K2b, #618).
import { parseAssets } from "../../core/assets.ts";
import { splitLines, strip, stripComment, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { assetsText, interpreted, plainNode, PROVIDER_ID } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";

const providersFlow = pythonRegex(String.raw`^providers:\s*\S`);
const followupsFlow = pythonRegex(String.raw`^followups:\s*([\[{].*)\Z`);

function unquotedChars(line: string): [number, string][] {
  const out: [number, string][] = [];
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    const esc =
      (quote === "'" && ch === "'" && line[i + 1] === "'") || (quote === '"' && ch === "\\");
    if (esc) {
      i++;
      continue;
    }
    if (quote !== undefined) quote = ch === quote ? undefined : quote;
    else if (ch === '"' || ch === "'") quote = ch;
    else out.push([i, ch]);
  }
  return quote === undefined ? out : [...out, [-1, ""]];
}

function hasNodeMarker(line: string): boolean {
  let expects = false;
  for (const [i, ch] of unquotedChars(line)) {
    if (i === -1) return false;
    if (
      ":,[{".includes(ch) ||
      (ch === "-" && line[i + 1] === " " && (i === 0 || line[i - 1] === " "))
    )
      expects = true;
    else if (expects && ch !== " " && ch !== "\t") {
      if ("&*!|>".includes(ch)) return true;
      expects = false;
    }
  }
  return false;
}

function flowClosed(text: string): boolean {
  const stack: string[] = [];
  for (const [i, ch] of unquotedChars(text)) {
    if (i === -1) return false;
    if (ch === "[" || ch === "{") stack.push(ch === "[" ? "]" : "}");
    else if ((ch === "]" || ch === "}") && stack.pop() !== ch) return false;
  }
  return stack.length === 0;
}

/** Defer on any text shape that cannot be edited byte-for-byte with Python. */
export function admitAssetsText(text: string): string {
  if (text.includes("\ufeff")) deferNow("assets contain BOM");
  if (text.includes("\r")) deferNow("assets contain CR");
  assetsText(Buffer.from(text, "utf8"));
  for (const raw of splitLines(text)) {
    const code = stripComment(raw);
    if (providersFlow.test(code)) deferNow("flow-style providers");
    const followup = followupsFlow.exec(code)?.[1];
    if (followup !== undefined && !flowClosed(followup)) deferNow("multi-line flow followups");
    if (hasNodeMarker(code)) deferNow("assets use YAML node syntax");
  }
  return text;
}

function validateAliases(id: string, raw: YamlValue | undefined, aliases: Map<string, string>) {
  if (raw === undefined || raw === null) return;
  if (!Array.isArray(raw)) deferNow("invalid or scoped provider aliases");
  for (const alias of raw) {
    if (typeof alias !== "string" || !PROVIDER_ID.test(alias)) deferNow("invalid provider aliases");
    const key = casefold(interpreted(alias));
    if (aliases.has(key) && aliases.get(key) !== id) deferNow("ambiguous provider alias");
    aliases.set(key, id);
  }
}

function validateProviders(value: YamlValue | undefined): void {
  if (value === undefined || value === null) return;
  if (!Array.isArray(value)) deferNow("providers layout error");
  const ids = new Map<string, string>();
  const aliases = new Map<string, string>();
  for (const entry of value) {
    const id = entry instanceof Map ? entry.get("id") : undefined;
    if (typeof id !== "string" || strip(id) === "") deferNow("providers layout error");
    const key = casefold(interpreted(id));
    if (ids.has(key)) deferNow("duplicate provider id");
    ids.set(key, id);
    validateAliases(id, (entry as YamlMap).get("aliases"), aliases);
  }
  for (const [k, owner] of aliases)
    if (ids.has(k) && ids.get(k) !== owner) deferNow("ambiguous provider alias");
}

/** Admit text and parse assets mapping, rejecting unmodelled overlays and layout errors. */
export function admitAssetsMapping(text: string): YamlMap {
  admitAssetsText(text);
  const loaded = parseAssets(text, "<assets>", plainNode);
  if (!loaded.ok) deferNow("assets are not a mapping");
  if (loaded.assets.has("harnesses")) deferNow("harnesses overlay");
  validateProviders(loaded.assets.get("providers"));
  return loaded.assets;
}

/** Match Python `_pool_id(view, pid)` for files without a `harnesses:` overlay. */
export function resolvePoolId(assets: YamlMap, pid: string): string {
  const providers = assets.get("providers");
  if (!Array.isArray(providers)) return pid;
  const target = casefold(interpreted(pid));
  let matched: string | undefined;
  for (const entry of providers) {
    const id = entry instanceof Map ? entry.get("id") : undefined;
    if (typeof id !== "string") continue;
    const raw = (entry as YamlMap).get("aliases");
    if (Array.isArray(raw) && raw.some((a) => typeof a === "string" && casefold(a) === target))
      return id;
    if (casefold(id) === target) matched = id;
  }
  return matched ?? pid;
}
