// Python-parity layout, duplicate-ID, and harness-overlay helpers for native `exhaust` (#3235).
import { effectiveAssets } from "../../host/harness-view.ts";
import { interpreted, plainNode } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { deferNow, deferralReason } from "../shared/result.ts";
import { admitAssetsText, resolvePoolId } from "./admit.ts";
import { maps, resolveModelInfo, truthy, type Catalog } from "./exhaust-model.ts";
import { badModels, isCap } from "./exhaust-reset.ts";
import {
  FLOW_PROVIDERS,
  normalizeEmptyProviders,
  parseScannedAssets,
  scanProvidersLayout,
  splitLines,
  type ProvidersScan,
  type YamlMap,
  type YamlValue,
} from "./exhaust-scan.ts";
import { scopedProviders } from "./provider-aliases.ts";

export { normalizeEmptyProviders };

const SAFE_REPR = pythonRegex(String.raw`^[\t\x20-\x7e\xa1-\xac\xae-\xff]*\Z`);
const REGEX_META = ".*+?^${}()|[]\\";
const LAYOUT_ACTION =
  "action: write providers as a block list with each entry starting with an unquoted id in assets.yaml, then rerun";

const escapeRegex = (s: string): string =>
  Array.from(s, (ch) => (REGEX_META.includes(ch) ? `\\${ch}` : ch)).join("");

const sortKeys = (map: YamlMap): string[] =>
  [...map.keys()].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));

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

function stableValue(value: YamlValue): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value instanceof Map)
    return sortKeys(value).map((k) => [k, stableValue(value.get(k) ?? null)]);
  return value;
}

function rawHarnessOverlayState(
  scopes: YamlMap,
  harness: string | undefined,
): readonly [[string, unknown][], unknown] {
  const rawLedger: [string, unknown][] = [];
  for (const name of sortKeys(scopes)) {
    const scope = scopes.get(name);
    if (!(scope instanceof Map)) {
      rawLedger.push([name, "malformed-scope"]);
      continue;
    }
    const prefs = scope.get("preferences");
    if (prefs !== undefined && !(prefs instanceof Map)) rawLedger.push([name, "malformed-prefs"]);
    else if (prefs instanceof Map && prefs.has("ledger"))
      rawLedger.push([name, stableValue(prefs.get("ledger") ?? null)]);
  }
  const active =
    harness !== undefined && scopes.has(harness) ? stableValue(scopes.get(harness) ?? null) : null;
  return [rawLedger, active];
}

/**
 * Snapshot overlay and ledger state affecting `exhaust` or `logAssets` pre-lock checks:
 * root `preferences` shape, effective `preferences.ledger` (root + active harness), raw
 * `harnesses:` ledger/malformed state across all scopes, and the active harness scope.
 */
export function overlayGuardKey(text: string | undefined, harness: string | undefined): string {
  if (text === undefined) return "none";
  if (!scanProvidersLayout(text).safe) return "unsafe";
  const loaded = parseScannedAssets(text, plainNode);
  if (!loaded.ok) return "not-a-mapping";
  const rootPrefsState =
    loaded.assets.has("preferences") && !(loaded.assets.get("preferences") instanceof Map)
      ? "malformed-root-prefs"
      : "ok";
  const effPrefs = applyHarnessOverlay(loaded.assets, harness).get("preferences");
  const effLedger =
    effPrefs instanceof Map && effPrefs.has("ledger")
      ? stableValue(effPrefs.get("ledger") ?? null)
      : null;
  if (!loaded.assets.has("harnesses")) return JSON.stringify([rootPrefsState, effLedger, [], null]);
  const scopes = loaded.assets.get("harnesses");
  if (!(scopes instanceof Map))
    return JSON.stringify([rootPrefsState, effLedger, "malformed", null]);
  const [rawLedger, active] = rawHarnessOverlayState(scopes, harness);
  return JSON.stringify([rootPrefsState, effLedger, rawLedger, active]);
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

function safeForCapacityFlow(text: string, scan: Extract<ProvidersScan, { safe: true }>): boolean {
  if (scan.count !== 1 || !scan.hasNonEmptyFlow) return false;
  const scrubbed = splitLines(text).map((raw) =>
    !raw.startsWith(" ") && FLOW_PROVIDERS.test(raw) ? "providers:" : raw,
  );
  try {
    admitAssetsText(scrubbed.join("\n"));
  } catch {
    return false;
  }
  return true;
}

function isPartitionedPool(p: YamlMap): boolean {
  if (p.get("policy") === "avoid") return false;
  const probe = p.get("probe");
  const kind = probe instanceof Map ? probe.get("kind") : undefined;
  const id = p.get("id");
  const isAg =
    typeof kind === "string" && truthy(kind)
      ? casefold(kind).trim() === "antigravity"
      : !truthy(p.get("pay_per_use")) &&
        typeof id === "string" &&
        casefold(id).trim() === "antigravity";
  return (
    isAg ||
    maps(p.get("groups")).some((g) => truthy(g.get("window")) || maps(g.get("windows")).length > 0)
  );
}

function hasEarlierGroupError(
  projected: YamlMap,
  canonical: string,
  vals: ReadonlyMap<string, string> | undefined,
  loadCatalog: (() => Catalog) | undefined,
): boolean {
  const target = casefold(canonical);
  const p = maps(projected.get("providers")).find(
    (entry) =>
      typeof entry.get("id") === "string" && casefold(entry.get("id") as string) === target,
  );
  const rawGroups = p?.get("groups");
  if (rawGroups !== undefined && rawGroups !== null && !Array.isArray(rawGroups)) return true;
  const groups = maps(rawGroups);
  const hasGroup = vals?.has("--group") === true;
  const hasModel = vals?.has("--model") === true;
  if (hasGroup || hasModel) {
    if (groups.length > 0) return true;
    if (!hasModel || hasGroup) return false;
    if (loadCatalog === undefined) return true;
    try {
      return resolveModelInfo(loadCatalog(), canonical, vals.get("--model")).amb;
    } catch {
      return true;
    }
  }
  return p !== undefined && groups.length > 0 && isPartitionedPool(p);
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
  let resolved: string;
  try {
    resolved =
      admitted !== undefined
        ? resolvePoolId(admitted, provider)
        : loaded.has("harnesses")
          ? effectiveAssets(loaded, harness).canonicalProvider(provider)
          : resolvePoolId(loaded, provider);
  } catch {
    return false;
  }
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

type AdmissionOpts = {
  readonly admitted?: YamlMap | undefined;
  readonly selecting?: boolean | undefined;
  readonly vals?: ReadonlyMap<string, string> | undefined;
  readonly loadCatalog?: (() => Catalog) | undefined;
};

const DUP_CHECK_REASONS = new Set([
  "duplicate provider id",
  "providers repeat an ID",
  "invalid provider id",
  "flow-style providers",
  "providers layout error",
]);

function resolveFlowProvidersError(
  text: string,
  loaded: YamlMap,
  scan: Extract<ProvidersScan, { safe: true }>,
  harness: string | undefined,
  message: string,
  provider: string,
  opts?: AdmissionOpts,
): ExhaustAdmissionOutcome | undefined {
  const projected = applyHarnessOverlay(loaded, harness);
  if (badModels(projected)) return undefined;
  let canonical: string;
  try {
    canonical = effectiveAssets(loaded, harness).canonicalProvider(provider);
  } catch {
    return undefined;
  }
  if (isCap(projected, message))
    return opts?.selecting !== true && safeForCapacityFlow(text, scan)
      ? { kind: "capacity", assets: scopedProviders(projected, harness) }
      : undefined;
  if (hasEarlierGroupError(projected, canonical, opts?.vals, opts?.loadCatalog)) return undefined;
  return scan.hasNonEmptyFlow ? { kind: "action", line: LAYOUT_ACTION } : undefined;
}

/** Map Python-parity `exhaust` admission/layout errors after projecting the active harness overlay. */
function resolveExhaustAdmissionError(
  text: string | undefined,
  err: unknown,
  harness: string | undefined,
  message: string,
  provider: string,
  opts?: AdmissionOpts,
): ExhaustAdmissionOutcome | undefined {
  if (text === undefined) return undefined;
  const reason = deferralReason(err);
  if (reason === undefined || !DUP_CHECK_REASONS.has(reason)) return undefined;
  const scan = scanProvidersLayout(text);
  if (!scan.safe) return undefined;
  const loaded = parseScannedAssets(text, plainNode);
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
  if (reason === "flow-style providers")
    return resolveFlowProvidersError(text, loaded.assets, scan, harness, message, provider, opts);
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
  vals?: ReadonlyMap<string, string>,
  loadCatalog?: () => Catalog,
):
  | { readonly kind: "assets"; readonly assets: YamlMap }
  | { readonly kind: "action"; readonly line: string } {
  if (
    original !== undefined &&
    !original.includes("\ufeff") &&
    !original.includes("\r") &&
    !scanProvidersLayout(original).safe
  )
    deferNow("multiline or shadowed providers need Python");
  try {
    return { kind: "assets", assets: load() };
  } catch (e) {
    const out = resolveExhaustAdmissionError(original, e, harness, message, provider, {
      selecting,
      vals,
      loadCatalog,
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
