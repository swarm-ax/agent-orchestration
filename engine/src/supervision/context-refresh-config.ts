import { checkoutRoot, readPolicy } from "../commands/selection/io.ts";
import { harnessView } from "../commands/selection/severity.ts";
import { DEFAULT_REFRESH_CAP, type ContextBudgetConfig } from "../context-budget/entry.ts";
import { loadAssets, preference } from "../core/assets.ts";
import { readBytes } from "./stop-hook-counters.ts";

export type RefreshHost = { assetsPath: string; cwd: string; home: string; env: NodeJS.ProcessEnv };

export function count(value: unknown): number | undefined {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 0
    ? number
    : undefined;
}

export function budgetConfig(host: RefreshHost): ContextBudgetConfig {
  const loaded = loadAssets(host.assetsPath, readBytes);
  if (!loaded.ok) throw new Error("assets");
  const { view } = harnessView(loaded.assets, host);
  const policy = readPolicy(checkoutRoot(host.cwd, host.env), () => [], false);
  if (policy.errors.length > 0 || policy.invalidFields.has("Context")) throw new Error("policy");
  const project = JSON.parse(policy.fields.get("Context") ?? "{}") as Record<string, unknown>;
  const local = (key: string) => preference(view, "context." + key);
  const thresholds = [
    project,
    {
      refresh_tokens: local("refresh_tokens"),
      refresh_percent: local("refresh_percent"),
    },
  ];
  const config = {
    fallbackTurns: count(local("fallback_turns")),
    fallbackBytes: count(local("fallback_bytes")),
    minCallsCacheWrite: count(local("min_calls_cache_write")),
    minCallsImplicitCache: count(local("min_calls_implicit_cache")),
  };
  for (const layer of thresholds) {
    const cap = layer.refresh_tokens;
    const percent = count(layer.refresh_percent);
    if (cap === null) return { ...config, refreshCap: null };
    if (typeof cap === "number" && cap > 0 && Number.isSafeInteger(cap))
      return { ...config, refreshCap: cap, windowFraction: 1 };
    if (layer.refresh_percent === null) return { ...config, refreshCap: null };
    if (percent !== undefined && percent > 0 && percent <= 100)
      return { ...config, refreshCap: DEFAULT_REFRESH_CAP, windowFraction: percent / 100 };
  }
  return config;
}
