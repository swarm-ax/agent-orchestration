// Fast pricing for a plain Codex pool with the exact multiplier in the loaded catalog.
import { loadCatalog } from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { deferNow } from "../shared/result.ts";
import type { LogAssets } from "./log-assets.ts";

export function fastMultiplier(assets: LogAssets, provider: string): number {
  if (assets.present || provider !== "codex") return deferNow("fast provider needs Python");
  const catalog = loadCatalog(skillFile("catalog.yaml"), assets.path);
  const quirks = catalog.get("quirks");
  const providerQuirk = quirks instanceof Map ? quirks.get(provider) : undefined;
  const multiplier =
    providerQuirk instanceof Map ? providerQuirk.get("fast_quota_multiplier") : undefined;
  return multiplier === 2.5 ? 2.5 : deferNow("fast multiplier needs Python");
}
