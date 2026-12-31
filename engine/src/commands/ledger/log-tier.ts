// The service tier and multiplier a completion takes from its select.
import type { Catalog } from "../../reviewer-selection/entry.ts";
import type { Target } from "./common.ts";
import type { LogAssets } from "./log-assets.ts";
import { fastMultiplier, storedMultiplier, type Multiplier } from "./log-fast.ts";
import { safeAttemptTarget } from "./log-handback-select.ts";
import type { Row } from "./log-item.ts";
import type { Receipt } from "./log-receipt.ts";
import type { LogCheckout } from "./log-repo.ts";
import { carried } from "./log-select.ts";
import { text, type Flags } from "./log-text.ts";

type Tier = { service_tier: string; quota_multiplier: Multiplier };

export function tierOf(
  row: Row | undefined,
  receipt: Receipt,
  flags: Flags,
  assets: LogAssets,
  source: { target: Target; checked: LogCheckout } | "handback",
  effective: string | undefined,
  catalog: () => Catalog,
): Tier {
  const explicit = flags.has("--service-tier");
  const selected = carried(row, "service_tier");
  const tier = !explicit && selected !== "" ? selected : receipt.tier;
  if (source !== "handback" && (tier === "fast" || selected === "fast"))
    safeAttemptTarget(source.target, source.checked);

  // The oracle loads the catalog for a fast entry even when the stored rate takes precedence.
  const pricing = tier === "fast" ? catalog() : undefined;
  const inherited = explicit ? undefined : storedMultiplier(row?.get("quota_multiplier"));
  if (inherited !== undefined) return { service_tier: tier, quota_multiplier: inherited };
  if (pricing === undefined)
    return { service_tier: tier, quota_multiplier: tier === "ultrafast" ? null : 1 };

  const reported = effective?.split(":")[0] ?? "";
  const given = text(flags, "--provider");
  const provider = reported !== "" ? reported : given !== "" ? given : carried(row, "provider");
  return { service_tier: tier, quota_multiplier: fastMultiplier(pricing, assets, provider) };
}
