// Case-folded duplicate provider ID check matching Python DuplicateProviderId (#3235 PR 1/3).
import { parseAssets } from "../../core/assets.ts";
import { pyRepr } from "../../core/policy-text.ts";
import { plainNode } from "../../host/text.ts";
import { casefold } from "../../plan-catalog/states.ts";

/**
 * Return Python's exact `action:` line for duplicate canonical provider IDs (block or
 * flow-style `providers:`), or `undefined` when none exist or the text should defer.
 */
export function duplicateProviderIdAction(text: string | undefined): string | undefined {
  if (text === undefined || text.includes("\ufeff") || text.includes("\r")) return undefined;
  const loaded = parseAssets(text, "<assets>", plainNode);
  if (!loaded.ok) return undefined;
  const providers = loaded.assets.get("providers");
  if (!Array.isArray(providers)) return undefined;
  const seen = new Set<string>();
  for (const entry of providers) {
    if (!(entry instanceof Map)) continue;
    const id = entry.get("id");
    if (typeof id !== "string" || id === "") continue;
    const key = casefold(id);
    if (seen.has(key))
      return `action: duplicate canonical provider ID ${pyRepr(id)} in assets.yaml; merge entries, keep the most restrictive state, and retry`;
    seen.add(key);
  }
  return undefined;
}
