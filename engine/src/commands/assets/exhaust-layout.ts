import { parseAssets } from "../../core/assets.ts";
import { splitLines, stripComment, type YamlMap } from "../../core/yaml.ts";
import { effectiveAssets } from "../../host/harness-view.ts";
import { plainNode, quoteProviderId } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { deferralReason } from "../shared/result.ts";
import { resolvePoolId } from "./admit.ts";
import { isCap } from "./exhaust-reset.ts";

const EMPTY_PROVIDERS = pythonRegex(String.raw`^providers:\s*\[\s*\]\s*(?:#.*)?\Z`);
const FLOW_PROVIDERS = pythonRegex(String.raw`^providers:\s*\S`);
const PRINTABLE_ASCII = pythonRegex(String.raw`^[ -~]*\Z`);
const REGEX_META = ".*+?^${}()|[]\\";
const LAYOUT_ACTION =
  "action: write providers as a block list with each entry starting with an unquoted id in assets.yaml, then rerun";

const escapeRegex = (s: string): string =>
  Array.from(s, (ch) => (REGEX_META.includes(ch) ? `\\${ch}` : ch)).join("");

function pyReprProviderId(id: string): string {
  if (PRINTABLE_ASCII.test(id) && !id.includes("\\")) {
    if (!id.includes("'")) return `'${id}'`;
    if (!id.includes('"')) return `"${id}"`;
  }
  return quoteProviderId(id);
}

export function applyHarnessOverlay(assets: YamlMap, harness: string | undefined): YamlMap {
  return assets.has("harnesses") ? effectiveAssets(assets, harness).assets : assets;
}

function firstDuplicateProviderId(text: string): string | undefined {
  const loaded = parseAssets(text, "<assets>", plainNode);
  if (!loaded.ok) return undefined;
  const rows = loaded.assets.get("providers");
  if (!Array.isArray(rows)) return undefined;
  const seen = new Set<string>();
  for (const entry of rows) {
    const id = entry instanceof Map ? entry.get("id") : undefined;
    if (typeof id !== "string" || id === "") continue;
    const key = casefold(id);
    if (seen.has(key)) return id;
    seen.add(key);
  }
  return undefined;
}

function hasNonBlockProviderEntry(text: string, provider: string, admitted?: YamlMap): boolean {
  const loaded =
    admitted !== undefined
      ? { ok: true as const, assets: admitted }
      : parseAssets(text, "<assets>", plainNode);
  if (!loaded.ok) return false;
  const rows = loaded.assets.get("providers");
  if (!Array.isArray(rows)) return false;
  const resolved = resolvePoolId(loaded.assets, provider);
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

/** Map Python-parity exhaust admission/layout errors to their exact action line. */
export function exhaustLayoutAction(
  text: string | undefined,
  err: unknown,
  message?: string,
  provider?: string,
  admitted?: YamlMap,
): string | undefined {
  if (text === undefined) return undefined;
  const reason = deferralReason(err);
  if (reason === "duplicate provider id" || reason === "providers repeat an ID") {
    const dup = firstDuplicateProviderId(text);
    return dup === undefined
      ? undefined
      : `action: duplicate canonical provider ID ${pyReprProviderId(dup)} in assets.yaml; merge entries, keep the most restrictive state, and retry`;
  }
  if (reason === "flow-style providers") {
    const loaded = parseAssets(text, "<assets>", plainNode);
    if (!loaded.ok) return undefined;
    if (message !== undefined && isCap(loaded.assets, message)) return undefined;
    const hasNonEmptyFlow = splitLines(text).some((raw) => {
      const code = stripComment(raw);
      return FLOW_PROVIDERS.test(code) && !EMPTY_PROVIDERS.test(code);
    });
    return hasNonEmptyFlow ? LAYOUT_ACTION : undefined;
  }
  if (reason === "providers layout error" && provider !== undefined) {
    return hasNonBlockProviderEntry(text, provider, admitted) ? LAYOUT_ACTION : undefined;
  }
  return undefined;
}
