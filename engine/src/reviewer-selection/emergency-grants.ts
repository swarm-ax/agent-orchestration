import { preference } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { catalogModels, type Catalog, type CatalogModel } from "./catalog.ts";
import { emergencyEfforts } from "./floors.ts";
import { parseTime, type Now } from "./quota.ts";
import { Defer } from "./text.ts";

const POOL_TARGET = pythonRegex(String.raw`^[A-Za-z0-9._/-]+:\*\Z`);
const DATE = String.raw`[0-9]{4}-[0-9]{2}-[0-9]{2}`;
const DATE_ONLY = pythonRegex(String.raw`^${DATE}\Z`);
const EXPIRY = pythonRegex(
  String.raw`^${DATE}[T ][0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,3})?)?(?:Z|[+-][0-9]{2}:[0-9]{2})\Z`,
);
const DIGIT = pythonRegex(String.raw`\d`);

export function emergencyTarget(catalog: Catalog): {
  model: (target: string) => string | undefined;
  valid: (target: string) => boolean;
} {
  const ids = new Set(catalogModels(catalog).map((model) => model.get("id")));
  const efforts = emergencyEfforts(catalog);
  const model = (target: string) => {
    if (ids.has(target)) return target;
    const at = target.lastIndexOf("@");
    const id = target.slice(0, at);
    return at >= 0 && ids.has(id) && efforts.has(target.slice(at + 1)) ? id : undefined;
  };
  return {
    model,
    valid: (target: string) => model(target) !== undefined || POOL_TARGET.test(target),
  };
}

type Access = (
  model: CatalogModel,
  provider: string,
  pool: (id: string) => string,
) => { allowed: boolean; blocked: ReadonlySet<string | null> };

export function emergencyAccess(active: readonly string[], catalog: Catalog): Access {
  const emergency = emergencyEfforts(catalog);
  return (model: CatalogModel, provider: string, pool: (id: string) => string) => {
    const id = model.get("id");
    const wildcard =
      provider !== "" &&
      active.some(
        (target) => target.endsWith(":*") && pool(target.slice(0, -2)) === pool(provider),
      );
    if (wildcard || (typeof id === "string" && active.includes(id)))
      return { allowed: true, blocked: new Set<string | null>() };
    if (model.get("cost") === "emergency") return { allowed: false, blocked: emergency };
    return {
      allowed: true,
      blocked: new Set(
        [...emergency].filter(
          (effort) =>
            typeof id !== "string" || effort === null || !active.includes(`${id}@${effort}`),
        ),
      ),
    };
  };
}

/** Whether a dated `until` is still ahead of `now`; a spelling Python drops is not. */
export function unexpired(entry: YamlMap, until: YamlValue | undefined, now: Now): boolean {
  if (until === "next-reset" && entry.has("bound"))
    throw new Defer("reviewer selection: a reset-bound emergency approval");
  if (typeof until !== "string" || until.trim() !== until) return false;
  if (EXPIRY.test(until)) {
    const end = parseTime(until, now);
    return end !== undefined && now.ms < end;
  }
  // Compact offset forms can also name an absolute expiry in Python.
  if (DIGIT.test(until) && !DATE_ONLY.test(until))
    throw new Defer("reviewer selection: an unusual emergency approval expiry");
  return false;
}

function standingEntry(entry: YamlMap, now: Now): boolean {
  const when = entry.get("when");
  if (
    [...entry.keys()].some((key) => !["target", "when", "until", "bound", "backstop"].includes(key))
  )
    return false;
  if (entry.has("when") && !(when instanceof Map)) return false;
  const headroom = when instanceof Map && when.size === 1 ? when.get("min_headroom") : undefined;
  const readsQuota = typeof headroom === "number" && headroom >= 0 && headroom <= 100;
  if (when instanceof Map && when.size > 0 && !readsQuota) return false;
  const until = entry.get("until");
  if ((entry.has("bound") || entry.has("backstop")) && until !== "next-reset") return false;
  if (entry.has("until") && !unexpired(entry, until, now)) return false;
  if (readsQuota)
    throw new Defer("reviewer selection: emergency approval depends on quota headroom");
  return true;
}

/** Access for offer readers that have no approval context. */
export function standingEmergencyAccess(assets: YamlMap, catalog: Catalog, now: Now): Access {
  const entries = preference(assets, "approved_emergency");
  const targets: string[] = [];
  if (Array.isArray(entries) && entries.length > 0) {
    const { valid } = emergencyTarget(catalog);
    for (const entry of entries) {
      const target = entry instanceof Map ? entry.get("target") : entry;
      if (typeof target !== "string" || !valid(target)) continue;
      if (entry instanceof Map && !standingEntry(entry, now)) continue;
      targets.push(target);
    }
  }
  return emergencyAccess(targets, catalog);
}
