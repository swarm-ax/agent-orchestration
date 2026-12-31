import { preference } from "../../core/assets.ts";
import { strip } from "../../core/yaml.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { flagStamp } from "../ledger/clock.ts";
import { deferNow } from "../selection/types.ts";

const grantedTier = (tier: string): number =>
  tier === "ultrafast" ? 2 : tier === "fast" || tier === "priority" ? 1 : 0;

function configuredFast(view: AssetsView | undefined, pool: string): boolean {
  const providers = view?.raw.get("providers");
  return (
    Array.isArray(providers) &&
    providers.some((row) => {
      const key = row instanceof Map ? row.get("id") : undefined;
      return (
        row instanceof Map &&
        typeof key === "string" &&
        key.toLowerCase() === pool.toLowerCase() &&
        row.get("service_tier") === "fast"
      );
    })
  );
}

const RESET = pythonRegex(String.raw`^reset(?::[A-Za-z0-9][A-Za-z0-9_-]*)?\Z`);
type Grant = { rank: number; until?: string };

function grantOf(item: unknown): Grant {
  if (!(item instanceof Map)) return { rank: 1 };
  const until: unknown = item.get("until");
  if (until === "next-reset") return deferNow(EXPIRING);
  const mode: unknown = item.has("tier") ? item.get("tier") : "fast";
  const known = ["target", "tier", "until", "when"];
  if (
    [...item.keys()].some((key) => !known.includes(String(key))) ||
    (mode !== "fast" && mode !== "ultrafast") ||
    (item.has("until") && typeof until !== "string")
  )
    return { rank: 0 };
  if (item.has("when")) {
    const when: unknown = item.get("when");
    if (!(when instanceof Map)) return { rank: 0 };
    if (when.size > 0) {
      if (item.has("until") || (when.size === 1 && when.has("min_headroom")))
        return deferNow(EXPIRING);
      return { rank: 0 };
    }
  }
  if (typeof until !== "string") return { rank: grantedTier(mode) };
  return RESET.test(until) ? { rank: 0 } : { rank: grantedTier(mode), until: flagStamp(until) };
}
const EXPIRING = "conditional or expiring fast tier settings need Python";

function entries(view: AssetsView | undefined, pool: string): unknown[] {
  const grants = view === undefined ? undefined : preference(view.raw, "approved_fast");
  const same = (value: string) => (view?.canonicalProvider(value) ?? value) === pool;
  return (Array.isArray(grants) ? grants : []).filter((item) => {
    const target: unknown = item instanceof Map ? item.get("target") : item;
    return typeof target === "string" && PROVIDER_ID.test(target) && same(target);
  });
}

export function conditionalGrant(view: AssetsView | undefined, id: string): boolean {
  const pool = view?.canonicalProvider(id) ?? id;
  return entries(view, pool).some((item) => item instanceof Map && item.has("when"));
}

export function approvedFast(
  view: AssetsView | undefined,
  id: string,
  tier: string,
  now: string,
): { now: boolean; timeless: boolean; expiry: string | undefined } {
  const pool = view?.canonicalProvider(id) ?? id;
  let current = configuredFast(view, pool) ? 1 : 0;
  let timeless = current;
  let expiry: string | undefined;
  for (const item of entries(view, pool)) {
    const { rank, until } = grantOf(item);
    if (until === undefined) timeless = Math.max(timeless, rank);
    else if (expiry === undefined || Date.parse(until) > Date.parse(expiry)) expiry = until;
    if (until === undefined || Date.parse(now) < Date.parse(until))
      current = Math.max(current, rank);
  }
  const needed = grantedTier(strip(tier).toLowerCase());
  const covers = (grant: number) => needed > 0 && needed <= grant;
  return { now: covers(current), timeless: covers(timeless), expiry };
}
