import { formatGeneral } from "../commands-ledger/history-shared.ts";
import { preference, type YamlMap, type YamlValue } from "../core/entry.ts";
import { inferProbe, providerQuirk, UNPROVEN } from "../host/quirks.ts";
import { PROVIDER_ID } from "../host/text.ts";
import { pythonRegex } from "../parity/regex.ts";
import { unexpired } from "../reviewer-selection/emergency-grants.ts";
import type { Now } from "../reviewer-selection/entry.ts";
import { deferNow } from "./types.ts";

const TIMESTAMP = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z`,
);

type Condition = "complexity" | "risk" | "role";
const CONDITIONS: Record<Condition, readonly string[]> = {
  complexity: ["trivial", "standard", "hard", "frontier"],
  risk: ["low", "medium", "high"],
  role: ["implementer", "reviewer", "orchestrator"],
};
type Task = Record<Condition, string>;

type Grant = {
  target: string;
  tier: "fast" | "ultrafast";
  when: Map<Condition, string[]>;
};

export type ServiceTier = {
  name: "default" | Grant["tier"];
  multiplier?: string;
  advisory?: string;
};

function readConditions(raw: YamlValue | undefined): Map<Condition, string[]> | undefined {
  if (raw === undefined) return new Map();
  if (!(raw instanceof Map)) return undefined;
  const when = new Map<Condition, string[]>();
  for (const [key, list] of Array.from(raw)) {
    if (key === "min_headroom") deferNow("a pending grant");
    if (!Object.hasOwn(CONDITIONS, key)) return undefined;
    const condition = key as Condition;
    const choices: readonly string[] = CONDITIONS[condition];
    if (!Array.isArray(list) || list.length === 0) return undefined;
    const accepted: string[] = [];
    for (const value of list) {
      if (typeof value !== "string" || !choices.includes(value)) return undefined;
      accepted.push(value);
    }
    when.set(condition, accepted);
  }
  return when;
}

function currentGrant(entry: YamlMap, until: YamlValue | undefined, now: Now): boolean {
  if (typeof until !== "string" || !TIMESTAMP.test(until)) deferNow("a pending grant");
  return unexpired(entry, until, now);
}

function readGrant(entry: YamlValue, now: Now): Grant | undefined {
  if (typeof entry === "string" && PROVIDER_ID.test(entry))
    return { target: entry, tier: "fast", when: new Map() };
  if (!(entry instanceof Map)) return undefined;
  const target = entry.get("target");
  if (typeof target !== "string" || !PROVIDER_ID.test(target)) return undefined;
  const tier = entry.has("tier") ? entry.get("tier") : "fast";
  if (tier !== "fast" && tier !== "ultrafast") return undefined;
  const until = entry.get("until");
  if (until === "next-reset" && entry.has("bound")) deferNow("a pending grant");
  if ([...entry.keys()].some((key) => !["target", "tier", "until", "when"].includes(key)))
    return undefined;
  const when = readConditions(entry.get("when"));
  if (when === undefined || (entry.has("until") && !currentGrant(entry, until, now)))
    return undefined;
  return { target, tier, when };
}

/** Whether an approval has a `when`, which makes the call's complexity and risk matter to Python. */
export function hasConditionalApproval(assets: YamlMap): boolean {
  return ["approved_emergency", "approved_fast"].some((key) => {
    const entries = preference(assets, key);
    return (
      Array.isArray(entries) && entries.some((entry) => entry instanceof Map && entry.has("when"))
    );
  });
}

function mismatch(grant: Grant, task: Task): string | undefined {
  for (const field of Object.keys(CONDITIONS) as Condition[]) {
    const choices = grant.when.get(field);
    if (choices !== undefined && !choices.includes(task[field]))
      return `${field} ${task[field] || "unknown"} not in [${choices.join(", ")}]`;
  }
  return undefined;
}

function multiplier(catalog: YamlMap, pool: YamlMap, provider: string, canonical: string) {
  const probe = inferProbe(pool, canonical);
  if (probe === UNPROVEN) deferNow("a fast service tier");
  const backend = probe instanceof Map ? probe.get("kind") : undefined;
  const quirks = catalog.get("quirks");
  if (!(quirks instanceof Map)) return undefined;
  for (const key of [provider, canonical, backend]) {
    const entry = typeof key === "string" ? quirks.get(key) : undefined;
    const value = entry instanceof Map ? entry.get("fast_quota_multiplier") : undefined;
    if (typeof value === "number" && Number.isFinite(value) && value > 0)
      return formatGeneral(value);
  }
  return undefined;
}

export type RankServiceTier = (
  pool: YamlMap,
  model: YamlMap,
  provider: string,
  poolId: (name: string) => string,
  notes: Set<string>,
) => ServiceTier;

export function fastTiers(
  assets: YamlMap,
  catalog: YamlMap,
  now: Now,
  task: Task,
): RankServiceTier {
  const entries = preference(assets, "approved_fast");
  const grants = Array.isArray(entries)
    ? entries.flatMap((entry) => readGrant(entry, now) ?? [])
    : [];
  return (pool, model, provider, poolId, notes) => {
    const policy = pool.get("service_tier");
    if (policy !== "fast" && policy !== "fast-when-approved") return { name: "default" };
    const canonical = poolId(provider);
    let name: ServiceTier["name"] = policy === "fast" ? "fast" : "default";
    for (const grant of grants) {
      if (poolId(grant.target) !== canonical) continue;
      const reason = mismatch(grant, task);
      if (reason !== undefined) notes.add(`note: grant for ${grant.target} skipped: ${reason}`);
      else if (name !== "ultrafast") name = grant.tier;
    }
    if (name === "default") return { name };
    const option = providerQuirk(catalog, pool, provider, canonical, "t3_tier_option");
    if (option === UNPROVEN) deferNow("a fast service tier");
    const quota = name === "fast" ? multiplier(catalog, pool, provider, canonical) : undefined;
    const supported = model.has("service_tiers") ? model.get("service_tiers") : ["default", "fast"];
    if (
      (quota !== undefined || (typeof option === "string" && option.length > 0)) &&
      Array.isArray(supported) &&
      supported.includes(name)
    )
      return { name, ...(quota === undefined ? {} : { multiplier: quota }) };
    return {
      name: "default",
      advisory: `advisory: ${provider}/${model.get("id") as string} does not expose ${name}; use service_tier=default`,
    };
  };
}
