import { selectQuotaProjection } from "../commands/ops/check-data.ts";
import { stamped } from "../commands/ops/check-followups.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { stampOf } from "../outcomes/dates.ts";
import { followupEntries } from "../outcomes/followups.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

const numericStamp = (value: YamlValue | undefined): number | undefined =>
  typeof value === "number" ? stampOf(value) : undefined;

/** Python writes a date onto a follow-up that has none. */
export function datedFollowups(followups: YamlValue | undefined): boolean {
  if (!Array.isArray(followups)) return true;
  return followups.every(
    (entry) =>
      entry instanceof Map &&
      ["recorded_at", "after", "seen_at"].some((key) => {
        const value = entry.get(key);
        return stamped(value ?? null) || numericStamp(value) !== undefined;
      }),
  );
}

function projectFollowup(entry: YamlValue): YamlValue {
  if (!(entry instanceof Map)) return entry;
  let checked = entry;
  for (const key of ["recorded_at", "seen_at"]) {
    const stamp = numericStamp(entry.get(key));
    if (stamp === undefined) continue;
    if (checked === entry) checked = new Map(entry);
    checked.set(key, new Date(stamp / 1000).toISOString());
  }
  return checked;
}

// The check projection uses canonical dates and a list. Selection still reads the raw values.
export function projectFollowups(assets: YamlMap): YamlMap {
  if (!assets.has("followups")) return assets;
  const followups = assets.get("followups");
  const checked = new Map(assets);
  if (Array.isArray(followups)) checked.set("followups", followups.map(projectFollowup));
  else checked.delete("followups");
  return checked;
}

function checkQuota(value: YamlValue, group: boolean): YamlValue {
  if (!(value instanceof Map)) return value;
  const projected = selectQuotaProjection(value, group);
  return projected ?? deferNow("assets shape");
}

function checkedProvider(provider: YamlValue): YamlValue {
  if (!(provider instanceof Map)) return provider;
  const checked = checkQuota(provider, false) as YamlMap;
  const groups = provider.get("groups");
  if (!Array.isArray(groups)) return checked;
  const projected = groups.map((group) => checkQuota(group, true));
  if (projected.every((group, index) => group === groups[index])) return checked;
  return new Map(checked).set("groups", projected);
}

/** Validate the readings before projecting them into the check-only view. */
export function projectSelectQuotaMetadata(assets: YamlMap): YamlMap {
  const providers = assets.get("providers");
  if (!Array.isArray(providers)) return assets;
  const projected = providers.map(checkedProvider);
  return projected.every((provider, index) => provider === providers[index])
    ? assets
    : new Map(assets).set("providers", projected);
}

export function withoutOrchestrator(assets: YamlMap): YamlMap {
  const preferences = assets.get("preferences");
  if (!(preferences instanceof Map) || !preferences.has("orchestrator")) return assets;
  const rest: YamlMap = new Map();
  preferences.forEach((value, key) => {
    if (key !== "orchestrator") rest.set(key, value);
  });
  return new Map(assets).set("preferences", rest);
}

/** Refuses or defers, so call it only once an offer is picked. */
export function requireQuietFollowups(host: Pick<SelectHost, "assets" | "now">): void {
  for (const entry of followupEntries(host.assets)) {
    const value = entry.get("after");
    const after = typeof value === "string" && stamped(value) ? Date.parse(value) : Number.NaN;
    if (entry.get("kind") === "resume" && entry.get("on_recovery") !== true && after > host.now.ms)
      continue;
    deferNow("a follow-up may be due");
  }
}
