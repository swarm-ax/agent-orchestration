import { parseAssets } from "../../core/assets.ts";
import { splitLines, stripComment, type YamlMap } from "../../core/yaml.ts";
import { effectiveAssets } from "../../host/harness-view.ts";
import { plainNode, quoteProviderId } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { deferralReason } from "../shared/result.ts";

const EMPTY_PROVIDERS = pythonRegex(String.raw`^providers:\s*\[\s*\]\s*(?:#.*)?\Z`);
const FLOW_PROVIDERS = pythonRegex(String.raw`^providers:\s*\S`);
const LAYOUT_ACTION =
  "action: write providers as a block list with each entry starting with an unquoted id in assets.yaml, then rerun";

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

/** Map Python-parity exhaust admission/layout errors to their exact action line. */
export function exhaustLayoutAction(text: string | undefined, err: unknown): string | undefined {
  if (text === undefined) return undefined;
  const reason = deferralReason(err);
  if (reason === "duplicate provider id" || reason === "providers repeat an ID") {
    const dup = firstDuplicateProviderId(text);
    return dup === undefined
      ? undefined
      : `action: duplicate canonical provider ID ${quoteProviderId(dup)} in assets.yaml; merge entries, keep the most restrictive state, and retry`;
  }
  if (reason === "flow-style providers") {
    const hasNonEmptyFlow = splitLines(text).some((raw) => {
      const code = stripComment(raw);
      return FLOW_PROVIDERS.test(code) && !EMPTY_PROVIDERS.test(code);
    });
    return hasNonEmptyFlow ? LAYOUT_ACTION : undefined;
  }
  return reason === "providers layout error" ? LAYOUT_ACTION : undefined;
}
