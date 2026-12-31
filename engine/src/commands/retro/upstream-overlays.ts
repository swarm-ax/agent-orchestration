import type { RetroEnv } from "../../commands-retro/types.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { retroPreferences } from "../selection/policy-check.ts";
import { deferNow } from "../shared/result.ts";

/** Admit overlays after the same diagnostic checks used by policy --check; `requirePlainAssets`
 * already rejects an overlay alias of the request or tracking repo. */
export function requirePlainUpstreamOverlays(
  assets: YamlMap,
  assetsPath: string,
  env: RetroEnv,
): void {
  if (!assets.has("harnesses")) return;
  const caller = { cwd: env.cwd, assetsPath, env: env.env ?? {} };
  if (retroPreferences(assets, assetsPath, assetsPath, caller).length > 0)
    deferNow("harness overlay diagnostics need Python");
}
