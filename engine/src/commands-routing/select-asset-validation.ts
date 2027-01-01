import { selectPreferenceProjection } from "../commands/ops/check-data.ts";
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
      !(entry instanceof Map) ||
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

function withoutUnparsed(scope: YamlMap): YamlMap {
  if (typeof scope.get("unparsed") !== "boolean") return scope;
  const checked = new Map(scope);
  checked.delete("unparsed");
  return checked;
}

function checkedProvider(provider: YamlValue, ranged: boolean): YamlValue {
  if (!(provider instanceof Map)) return provider;
  let checked = withoutUnparsed(provider);
  // The pool family routes offers. Python checks the model family in the catalog.
  if (ranged && typeof provider.get("family") === "string" && provider.get("family") !== "") {
    checked = new Map(checked);
    checked.delete("family");
  }
  const groups = provider.get("groups");
  if (!Array.isArray(groups)) return checked;
  const projected = groups.map((group) => (group instanceof Map ? withoutUnparsed(group) : group));
  if (projected.every((group, index) => group === groups[index])) return checked;
  return new Map(checked).set("groups", projected);
}

/**
 * Python accepts this diagnostic marker without validating it. Ranking uses the original quota
 * readings, and reserveNotes still defers when Python may queue a short reset.
 */
export function projectSelectQuotaMetadata(assets: YamlMap, ranged = false): YamlMap {
  const providers = assets.get("providers");
  if (!Array.isArray(providers)) return assets;
  const projected = providers.map((provider) => checkedProvider(provider, ranged));
  return projected.every((provider, index) => provider === providers[index])
    ? assets
    : new Map(assets).set("providers", projected);
}

export function projectSelectPreferences(assets: YamlMap): YamlMap {
  return selectPreferenceProjection(assets);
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
