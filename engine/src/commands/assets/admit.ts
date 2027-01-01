// Admission and defer checks for native assets.yaml line-editing primitives (K2b, #618).
import { parseAssets } from "../../core/assets.ts";
import { splitLines, strip, stripComment, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { assetsText, interpreted, plainNode, PROVIDER_ID } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";

const providersFlow = pythonRegex(String.raw`^providers:\s*\S`);
const followupsFlow = pythonRegex(String.raw`^followups:\s*([\[{].*)\Z`);
const intFloat = pythonRegex(String.raw`(?:^|[\s\[{,:])-?[0-9]+\.0+(?=\Z|[\s\]},])`);

function unquotedChars(line: string): { chars: [number, string][]; masked: string } {
  const chars: [number, string][] = [];
  let masked = "";
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    const esc =
      (quote === "'" && ch === "'" && line[i + 1] === "'") || (quote === '"' && ch === "\\");
    if (esc) {
      masked += "qq";
      i++;
      continue;
    }
    const opens = (ch === '"' || ch === "'") && (i === 0 || " \t[{,:".includes(line[i - 1] ?? ""));
    if (quote !== undefined || opens) {
      quote = quote === undefined ? ch : ch === quote ? undefined : quote;
      masked += "q";
    } else {
      chars.push([i, ch]);
      masked += ch;
    }
  }
  return { chars: quote === undefined ? chars : [...chars, [-1, ""]], masked };
}

function hasNodeMarker(line: string, chars: [number, string][]): boolean {
  let expects = false;
  for (const [i, ch] of chars) {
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
  for (const [i, ch] of unquotedChars(text).chars) {
    if (i === -1) return false;
    if (ch === "[" || ch === "{") stack.push(ch === "[" ? "]" : "}");
    else if ((ch === "]" || ch === "}") && stack.pop() !== ch) return false;
  }
  return stack.length === 0;
}

/** Defer on any text shape that cannot be edited byte-for-byte with Python. */
export function admitAssetsText(text: string, opts?: AdmitAssetsOptions): string {
  if (text.includes("\ufeff")) deferNow("assets contain BOM");
  if (text.includes("\r")) deferNow("assets contain CR");
  assetsText(Buffer.from(text, "utf8"));
  for (const raw of splitLines(text)) {
    const code = stripComment(raw);
    if (
      providersFlow.test(code) &&
      !(opts?.probe === true && flowClosed(code) && strip(code.slice(10)).startsWith("["))
    )
      deferNow("flow-style providers");
    const followup = followupsFlow.exec(code)?.[1];
    if (followup !== undefined && !flowClosed(followup)) deferNow("multi-line flow followups");
    // Probe uses the parser's plain-node and number-slot checks below. That
    // lets it distinguish flow collection prefixes from literal alias values.
    if (opts?.probe === true) continue;
    const { chars, masked } = unquotedChars(code);
    if (hasNodeMarker(code, chars)) deferNow("assets use YAML node syntax");
    if (intFloat.test(masked)) deferNow("integer float in assets");
  }
  return text;
}

function validateAliases(id: string, raw: YamlValue | undefined, aliases: Map<string, string>) {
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
    if ((entry as YamlMap).has("aliases"))
      validateAliases(id, (entry as YamlMap).get("aliases"), aliases);
  }
  for (const [k, owner] of Array.from(aliases))
    if (ids.has(k) && ids.get(k) !== owner) deferNow("ambiguous provider alias");
}

export type AdmitAssetsOptions = {
  /** Allow a top-level `harnesses:` mapping (caller must apply harness overlays itself). */
  readonly allowHarnesses?: boolean;
  readonly probe?: boolean;
};

/** Admit text and parse assets mapping, rejecting unmodelled overlays and layout errors. */
export function admitAssetsMapping(
  text: string,
  project?: (assets: YamlMap) => YamlMap,
  opts?: AdmitAssetsOptions,
): YamlMap {
  admitAssetsText(text, opts);
  const decimals: { parent: object; key: string }[] = [];
  const loaded = parseAssets(
    text,
    "<assets>",
    plainNode,
    false,
    false,
    opts?.probe === true
      ? {
          discarded: () => deferNow("ambiguous assets mapping"),
          numberSlot: (parent, key, raw) => {
            if (raw.includes(".") && Number.isInteger(Number(raw))) decimals.push({ parent, key });
          },
        }
      : undefined,
  );
  if (!loaded.ok) deferNow("assets are not a mapping");
  // Thresholds are compared numerically and never rendered back into an edit.
  for (const { parent, key } of decimals)
    if (
      parent !== loaded.assets.get("preferences") ||
      !["low_threshold", "exhausted_threshold"].includes(key)
    )
      deferNow("integer float in assets");
  if (opts?.allowHarnesses !== true && loaded.assets.has("harnesses"))
    deferNow("harnesses overlay");
  const assets = project?.(loaded.assets) ?? loaded.assets;
  validateProviders(assets.get("providers"));
  return assets;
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
