import type { RetroEnv } from "../../commands-retro/types.ts";
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { openThread } from "../../host/thread.ts";
import { retroPreferences } from "../selection/policy-check.ts";
import { deferNow } from "../shared/result.ts";

/** Admit unrelated overlays after the same diagnostic checks used by policy --check. */
export function requirePlainUpstreamOverlays(
  assets: YamlMap,
  assetsPath: string,
  env: RetroEnv,
): void {
  if (!assets.has("harnesses")) return;
  const caller = { cwd: env.cwd, assetsPath, env: env.env ?? {} };
  if (retroPreferences(assets, assetsPath, assetsPath, caller).length > 0)
    deferNow("harness overlay diagnostics need Python");

  const overlays = assets.get("harnesses");
  const { harness } = openThread(caller);
  const scope =
    overlays instanceof Map && harness !== undefined ? overlays.get(harness) : undefined;
  if (!(scope instanceof Map)) return;
  const aliases = preference(scope, "ledger.repo_aliases");
  if (aliases instanceof Map && aliases.size > 0) deferNow("harness overlay aliases need Python");
}
