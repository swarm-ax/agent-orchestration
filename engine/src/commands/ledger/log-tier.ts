// The service tier and multiplier a completion takes from its select.
import type { Target } from "./common.ts";
import type { LogAssets } from "./log-assets.ts";
import { fastMultiplier } from "./log-fast.ts";
import { safeAttemptTarget } from "./log-handback-select.ts";
import type { Row } from "./log-item.ts";
import type { Receipt } from "./log-receipt.ts";
import type { LogCheckout } from "./log-repo.ts";
import { carried } from "./log-select.ts";
import { text, type Flags } from "./log-text.ts";

type Tier = { service_tier: string; quota_multiplier: number | null };
function inheritedTier(row: Row | undefined, receipt: Receipt, flags: Flags): Tier {
  if (!flags.has("--service-tier") && row?.get("service_tier") === "fast")
    return { service_tier: "fast", quota_multiplier: 2.5 };
  if (flags.has("--service-tier") || row?.get("service_tier") !== "ultrafast")
    return { service_tier: receipt.tier, quota_multiplier: receipt.multiplier };
  return {
    service_tier: "ultrafast",
    quota_multiplier:
      !row.has("quota_multiplier") || row.get("quota_multiplier") === null ? null : 1,
  };
}

export function tierOf(
  row: Row | undefined,
  receipt: Receipt,
  flags: Flags,
  assets: LogAssets,
  target: Target,
  checked: LogCheckout,
  effective: string | undefined,
  cwd: string,
): Tier {
  const tier = inheritedTier(row, receipt, flags);
  if (tier.service_tier === "fast" || row?.get("service_tier") === "fast")
    safeAttemptTarget(target, checked);
  if (tier.service_tier === "fast") {
    const fromEffective = effective?.split(":")[0] ?? "";
    const given = text(flags, "--provider");
    const provider =
      fromEffective !== "" ? fromEffective : given !== "" ? given : carried(row, "provider");
    tier.quota_multiplier = fastMultiplier(assets, provider, cwd, text(flags, "--catalog"));
  }
  return tier;
}
