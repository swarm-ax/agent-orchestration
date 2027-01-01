// The assets `launch` may read without its probe, which would leave them as they are.
import { existsSync, readFileSync } from "node:fs";

import { RESET } from "../commands-routing/ledger-lines.ts";
import { fixedTime, hour24 } from "../commands/assets/followups-approvals.ts";
import { loadAssets, preference, type YamlMap, type YamlValue } from "../core/entry.ts";
import { hasCodexHome } from "./launch-execution.ts";
import type { DispatchEnv } from "./result.ts";

/** Whether the probe may bind, end or remove an approval. It keeps the ones it cannot read. */
function refreshed(entry: YamlValue, nowMs: number): boolean {
  const until = entry instanceof Map ? entry.get("until") : undefined;
  if (typeof until !== "string") return false;
  const end = fixedTime(until);
  return end === undefined ? RESET.test(until) || hour24.test(until) : end <= nowMs;
}

function approvalsRefresh(assets: YamlMap, nowMs: number): boolean {
  return ["approved_emergency", "approved_fast"].some((key) => {
    const entries = preference(assets, key);
    return Array.isArray(entries) && entries.some((entry) => refreshed(entry, nowMs));
  });
}

function isStaticProvider(item: unknown): boolean {
  if (!(item instanceof Map)) return false;
  const status: unknown = item.get("status");
  if (item.has("probe") || (status !== undefined && status !== "ok")) return false;
  const groups: unknown = item.get("groups");
  return (
    !Array.isArray(groups) ||
    groups.every(
      (g) => g instanceof Map && (g.get("status") === undefined || g.get("status") === "ok"),
    )
  );
}

export function staticLaunchAssets(
  assetsPath: string,
  env: DispatchEnv,
  nowMs = Date.now(),
): YamlMap | undefined {
  if (!existsSync(assetsPath) || hasCodexHome(env)) return undefined;
  const loaded = loadAssets(
    assetsPath,
    (file) => (existsSync(file) ? readFileSync(file) : undefined),
    true,
  );
  if (!loaded.ok) return undefined;
  const approvals = loaded.assets.get("approvals");
  const providers = loaded.assets.get("providers");
  if (Array.isArray(approvals) && approvals.length > 0) return undefined;
  if (Array.isArray(providers) && !providers.every(isStaticProvider)) return undefined;
  if (approvalsRefresh(loaded.assets, nowMs)) return undefined;
  return loaded.assets;
}
