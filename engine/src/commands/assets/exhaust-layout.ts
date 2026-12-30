// Python-parity layout, duplicate-ID, and harness-overlay helpers for native `exhaust` (#3235).
import { parseAssets } from "../../core/assets.ts";
import { splitLines, stripComment, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { effectiveAssets } from "../../host/harness-view.ts";
import { interpreted, plainNode } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { deferralReason } from "../shared/result.ts";
import { admitAssetsText, resolvePoolId } from "./admit.ts";
import { badModels, isCap } from "./exhaust-reset.ts";
import { scopedProviders } from "./provider-aliases.ts";

const EMPTY_PROVIDERS = pythonRegex(String.raw`^providers:\s*\[\s*\]\s*(?:#.*)?\Z`);
const EMPTY_BRACKETS = pythonRegex(String.raw`\[\s*\]`);
const FLOW_PROVIDERS = pythonRegex(String.raw`^providers:\s*\S`);
const SAFE_REPR = pythonRegex(String.raw`^[\t\x20-\x7e\xa1-\xac\xae-\xff]*\Z`);
const REGEX_META = ".*+?^${}()|[]\\";
const LAYOUT_ACTION =
  "action: write providers as a block list with each entry starting with an unquoted id in assets.yaml, then rerun";

const escapeRegex = (s: string): string =>
  Array.from(s, (ch) => (REGEX_META.includes(ch) ? `\\${ch}` : ch)).join("");

/** Match Python `repr(id)` quoting for provider diagnostics; return undefined to defer. */
function pyReprProviderId(id: string): string | undefined {
  if (!SAFE_REPR.test(id)) return undefined;
  const quote = id.includes("'") && !id.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of id) {
    if (ch === "\t") out += "\\t";
    else if (ch === "\\" || ch === quote) out += `\\${ch}`;
    else out += ch;
  }
  return `${out}${quote}`;
}

/** Project the active harness overlay onto parsed assets before classification or validation. */
export function applyHarnessOverlay(assets: YamlMap, harness: string | undefined): YamlMap {
  return assets.has("harnesses") ? effectiveAssets(assets, harness).assets : assets;
}

/** Convert the first empty flow-style `providers: []` line to block form like Python. */
export function normalizeEmptyProviders(text: string | undefined): string | undefined {
  if (text === undefined || text.includes("\ufeff") || text.includes("\r")) return text;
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

function stableValue(value: YamlValue): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value instanceof Map)
    return [...value.keys()]
      .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((k) => [k, stableValue(value.get(k) ?? null)]);
  return value;
}

/**
 * Snapshot overlay state that affects `exhaust` or `logAssets` pre-lock checks:
 * any malformed scope / `preferences.ledger` across all harnesses, plus the active harness scope.
 */
export function overlayGuardKey(text: string | undefined, harness: string | undefined): string {
  if (text === undefined) return "none";
  const loaded = parseAssets(text, "<assets>", plainNode);
  if (!loaded.ok || !loaded.assets.has("harnesses")) return "none";
  const scopes = loaded.assets.get("harnesses");
  if (!(scopes instanceof Map)) return "malformed";
  const ledger: [string, unknown][] = [];
  for (const name of [...scopes.keys()].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const scope = scopes.get(name);
    if (!(scope instanceof Map)) {
      ledger.push([name, "malformed-scope"]);
      continue;
    }
    const prefs = scope.get("preferences");
    if (prefs !== undefined && !(prefs instanceof Map)) ledger.push([name, "malformed-prefs"]);
    else if (prefs instanceof Map && prefs.has("ledger"))
      ledger.push([name, stableValue(prefs.get("ledger") ?? null)]);
  }
  const active =
    harness !== undefined && scopes.has(harness) ? stableValue(scopes.get(harness) ?? null) : null;
  return JSON.stringify([ledger, active]);
}

function firstDuplicateProviderId(assets: YamlMap): string | undefined {
  const rows = assets.get("providers");
  if (!Array.isArray(rows)) return undefined;
  const seen = new Set<string>();
  for (const entry of rows) {
    const id = entry instanceof Map ? entry.get("id") : undefined;
    if (typeof id !== "string" || id === "") continue;
    const key = casefold(interpreted(id));
    if (seen.has(key)) return id;
    seen.add(key);
  }
  return undefined;
}

function safeForCapacityFlow(text: string): boolean {
  if (text.includes("\ufeff") || text.includes("\r")) return false;
  let flowCount = 0;
  const scrubbed = splitLines(text).map((raw) => {
    const code = stripComment(raw);
    if (!FLOW_PROVIDERS.test(code)) return raw;
    flowCount += 1;
    return "providers:";
  });
  if (flowCount !== 1) return false;
  try {
    admitAssetsText(scrubbed.join("\n"));
  } catch {
    return false;
  }
  return true;
}

function hasNonBlockProviderEntry(
  text: string,
  loaded: YamlMap,
  harness: string | undefined,
  provider: string,
  admitted?: YamlMap,
): boolean {
  const rows = (admitted ?? loaded).get("providers");
  if (!Array.isArray(rows)) return false;
  const resolved =
    admitted !== undefined
      ? resolvePoolId(admitted, provider)
      : loaded.has("harnesses")
        ? effectiveAssets(loaded, harness).canonicalProvider(provider)
        : resolvePoolId(loaded, provider);
  const target = casefold(resolved);
  const matched = rows.some(
    (entry) =>
      entry instanceof Map &&
      typeof entry.get("id") === "string" &&
      casefold(entry.get("id") as string) === target,
  );
  if (!matched) return false;
  const idPat = pythonRegex(String.raw`^\s*-\s+id:\s*${escapeRegex(resolved)}\s*(?:#.*)?\Z`);
  return !splitLines(text).some((line) => idPat.test(line));
}

type ExhaustAdmissionOutcome =
  | { readonly kind: "action"; readonly line: string }
  | { readonly kind: "capacity"; readonly assets: YamlMap };

const DUP_CHECK_REASONS = new Set([
  "duplicate provider id",
  "providers repeat an ID",
  "invalid provider id",
  "flow-style providers",
  "providers layout error",
]);

/** Map Python-parity `exhaust` admission/layout errors after projecting the active harness overlay. */
function resolveExhaustAdmissionError(
  text: string | undefined,
  err: unknown,
  harness: string | undefined,
  message: string,
  provider: string,
  opts?: { readonly admitted?: YamlMap; readonly selecting?: boolean },
): ExhaustAdmissionOutcome | undefined {
  if (text === undefined) return undefined;
  const reason = deferralReason(err);
  if (reason === undefined || !DUP_CHECK_REASONS.has(reason)) return undefined;
  const loaded = parseAssets(text, "<assets>", plainNode);
  if (!loaded.ok) return undefined;
  const dup = firstDuplicateProviderId(loaded.assets);
  if (dup !== undefined) {
    const quoted = pyReprProviderId(dup);
    return quoted === undefined
      ? undefined
      : {
          kind: "action",
          line: `action: duplicate canonical provider ID ${quoted} in assets.yaml; merge entries, keep the most restrictive state, and retry`,
        };
  }
  if (reason === "flow-style providers") {
    const projected = applyHarnessOverlay(loaded.assets, harness);
    if (badModels(projected)) return undefined;
    if (isCap(projected, message))
      return opts?.selecting !== true && safeForCapacityFlow(text)
        ? { kind: "capacity", assets: scopedProviders(projected, harness) }
        : undefined;
    const hasNonEmptyFlow = splitLines(text).some((raw) => {
      const code = stripComment(raw);
      return FLOW_PROVIDERS.test(code) && !EMPTY_PROVIDERS.test(code);
    });
    return hasNonEmptyFlow ? { kind: "action", line: LAYOUT_ACTION } : undefined;
  }
  if (
    reason === "providers layout error" &&
    hasNonBlockProviderEntry(text, loaded.assets, harness, provider, opts?.admitted)
  )
    return { kind: "action", line: LAYOUT_ACTION };
  return undefined;
}

/** Admit pre-lock exhaust assets, returning a handled action line or safe capacity-only assets. */
export function admitExhaustPre(
  original: string | undefined,
  load: () => YamlMap,
  harness: string | undefined,
  message: string,
  provider: string,
  selecting: boolean,
):
  | { readonly kind: "assets"; readonly assets: YamlMap }
  | { readonly kind: "action"; readonly line: string } {
  try {
    return { kind: "assets", assets: load() };
  } catch (e) {
    const out = resolveExhaustAdmissionError(original, e, harness, message, provider, {
      selecting,
    });
    if (out?.kind === "action") return out;
    if (out?.kind === "capacity") return { kind: "assets", assets: out.assets };
    throw e;
  }
}

/** Run `edit` while mapping Python-parity layout errors to their action line. */
export function editExhaustLines(
  edit: () => string[],
  source: string | undefined,
  harness: string | undefined,
  message: string,
  provider: string,
  fresh: YamlMap,
  selecting: boolean,
): { readonly ok: true; readonly lines: string[] } | { readonly ok: false; readonly line: string } {
  try {
    return { ok: true, lines: edit() };
  } catch (e) {
    const out = resolveExhaustAdmissionError(source, e, harness, message, provider, {
      admitted: fresh,
      selecting,
    });
    if (out?.kind === "action") return { ok: false, line: out.line };
    throw e;
  }
}
