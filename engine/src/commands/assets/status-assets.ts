import type { YamlMap } from "../../core/yaml.ts";
import { admitAssetsMapping } from "./admit.ts";
import { detectHarness, scopedProviders } from "./followups-actions.ts";

/** Resolve aliases in a view of the snapshot, leaving all scopes in the source lines. */
export function statusAssetsReader(
  env: Readonly<Record<string, string | undefined>>,
): (text: string) => YamlMap {
  const harness = detectHarness(env);
  return (text: string) =>
    admitAssetsMapping(text, (assets) => {
      const providers = assets.get("providers");
      const scoped =
        Array.isArray(providers) &&
        providers.some((row) => row instanceof Map && row.get("aliases") instanceof Map);
      return scoped ? scopedProviders(assets, harness) : assets;
    });
}
