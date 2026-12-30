// Inline discovery notes from check_available_notes, for assets with unambiguous aliases and no
// harness overlays. The effective view keeps the offered provider spelling in this case.
import { preference, pyRepr } from "../../core/entry.ts";
import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { HARNESS_ID, PROVIDER_ID } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  catalogModels,
  keyText,
  modelNames,
  type CatalogModel,
} from "../../reviewer-selection/catalog.ts";
import { avoidMatch, norm, pools, resolver, type Resolve } from "../../reviewer-selection/entry.ts";
import { deferNow } from "../selection/types.ts";
import { calendar } from "./check-local.ts";

export {
  discoveryDriftLines,
  expandDiscovery,
  readDiscoveryText,
  type DiscoveryDiff,
} from "./check-discovery.ts";

const PRINTABLE = pythonRegex(String.raw`^[ -~]*\Z`);
const CAP = 10;

function aliases(scoped: YamlMap): YamlValue[] {
  const out: YamlValue[] = [];
  for (const [scope, value] of Array.from(scoped)) {
    if (!HARNESS_ID.test(scope)) deferNow("invalid provider alias scope");
    for (const name of Array.isArray(value) ? value : [value]) {
      if (typeof name !== "string" || !PROVIDER_ID.test(name))
        deferNow("invalid scoped provider alias");
      out.push(name);
    }
  }
  return out;
}

/** Flatten alias scopes for validation only. A conflict in any scope needs Python. */
export function availableAssets(assets: YamlMap): YamlMap {
  const providers = assets.get("providers");
  if (!Array.isArray(providers)) return assets;
  const checked = providers.map((row) => {
    const scoped = row instanceof Map ? row.get("aliases") : undefined;
    if (!(row instanceof Map) || !(scoped instanceof Map)) return row;
    return new Map(row).set("aliases", aliases(scoped));
  });
  return new Map(assets).set("providers", checked);
}

type Note = readonly [reason: string, item: string, text: string];
const capped = (items: string[]): string[] =>
  items.length <= CAP
    ? items
    : [...items.slice(0, CAP), `… ${String(items.length - CAP)} more (rerun with --full)`];

function render(notes: readonly Note[], full: boolean): string[] {
  if (full) return notes.map(([, , text]) => text);
  const groups = new Map<string, string[]>();
  for (const [reason, item] of notes) {
    const members = groups.get(reason) ?? [];
    members.push(item);
    groups.set(reason, members);
  }
  return Array.from(groups).map(
    ([reason, members]) => `note: ${reason}: ${capped(members).join(", ")}`,
  );
}

function needsModel(
  need: string,
  offered: ReadonlyMap<string, Set<string>>,
  all: ReadonlySet<string>,
  names: ReadonlySet<string>,
  canon: (raw: string) => string,
): boolean {
  if (!need.toLowerCase().startsWith("provider:"))
    return names.has(norm(need)) && !all.has(canon(need));
  const parts = need.slice("provider:".length).split("/").map(strip).filter(Boolean);
  if (parts.length !== 2 && parts.length !== 3) return false;
  const models = offered.get(norm(parts[0] ?? ""));
  const mid = parts.at(-1) ?? "";
  return models === undefined || (names.has(norm(mid)) && !models.has(canon(mid)));
}

function followupNotes(
  rows: YamlValue | undefined,
  offered: ReadonlyMap<string, Set<string>>,
  all: ReadonlySet<string>,
  names: ReadonlySet<string>,
  canon: (raw: string) => string,
): Note[] {
  const notes: Note[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const [ref, raw] = row instanceof Map ? [row.get("ref"), row.get("needs")] : [];
    if (typeof ref !== "string" || typeof raw !== "string") continue;
    const need = strip(raw);
    if (needsModel(need, offered, all, names, canon))
      notes.push([
        "followup needs a model that is not available",
        `${ref} (needs ${need})`,
        `[note] followup ${ref} needs ${need}, which is not available`,
      ]);
  }
  return notes;
}

function badPair(
  pair: string,
  provider: string,
  model: string,
  names: ReadonlySet<string>,
  resolve: Resolve,
): boolean {
  if (
    provider === "" ||
    provider.includes(" ") ||
    model === "" ||
    pair.includes(";") ||
    !PRINTABLE.test(pair)
  )
    return true;
  const joined = model
    .split(" ")
    .filter(Boolean)
    .slice(1)
    .some((part) => part.includes(":") || names.has(norm(part)));
  return joined && !resolve(model, true, true).some(Boolean);
}

function staleWarnings(
  active: ReadonlySet<CatalogModel>,
  catalog: YamlMap,
  assets: YamlMap,
  day: number,
  full: boolean,
): string[] {
  const days = preference(assets, "catalog.stale_days") ?? 90;
  const versions = catalog.get("index_versions");
  if (typeof days !== "number" || days <= 0 || !(versions instanceof Map)) return [];
  const sources = new Map<string, string[]>();
  for (const model of active) {
    const source = keyText(model.get("source"));
    if (source === undefined || source === "") continue;
    const ids = sources.get(source) ?? [];
    ids.push(keyText(model.get("id")) ?? "");
    sources.set(source, ids);
  }
  const warnings: string[] = [];
  for (const source of [...sources.keys()].sort()) {
    const meta = versions.get(source);
    if (!(meta instanceof Map)) continue;
    const ids = (sources.get(source) ?? []).toSorted();
    const label = `${String(ids.length)} active model(s): ${(full ? ids : capped(ids)).join(", ")}`;
    const raw = meta.get("retrieved");
    const retrieved = calendar(raw);
    const field = `index_versions.${source}.retrieved in catalog.yaml`;
    if (retrieved === undefined) {
      warnings.push(
        `catalog index source ${source} lacks a valid retrieved YYYY-MM-DD date (${label}); update ${field}`,
      );
      continue;
    }
    const age = Math.floor((day - retrieved) / 86_400_000);
    if (age > days)
      warnings.push(
        `catalog index source ${source} retrieved ${keyText(raw) ?? ""} is ${String(age)}d old (>${String(days)}d; ${label}); refresh ${field} or set preferences.catalog.stale_days: 0`,
      );
  }
  return warnings;
}

function configuredMetered(providers: readonly YamlMap[]): string[] {
  const names: string[] = [];
  for (const pool of providers) {
    if (pool.get("policy") === "avoid") continue;
    const groups = pool.get("groups");
    for (const group of Array.isArray(groups) ? groups : []) {
      if (!(group instanceof Map) || group.get("policy") === "avoid") continue;
      const models = group.get("models");
      if (Array.isArray(models)) {
        for (const name of models) if (typeof name === "string" && name !== "") names.push(name);
      } else {
        const name = group.get("name");
        if (typeof name === "string" && name !== "") names.push(name);
      }
    }
    const efforts = pool.get("model_efforts");
    if (efforts instanceof Map) names.push(...efforts.keys());
  }
  return names;
}

/** Active index sources and price coverage use the catalog resolver without provider suffixes. */
export function catalogHygiene(
  pairs: readonly string[] | undefined,
  assets: YamlMap,
  catalog: YamlMap,
  day: number,
  full: boolean,
): string[] {
  const models = catalogModels(catalog);
  const resolve = resolver(catalog);
  const avoid = avoidMatch(assets, resolve);
  const metered = pools(assets).filter((row) => row.get("pay_per_use") === true);
  const active = new Set<CatalogModel>();
  const missing = new Set<string>();
  const record = (model: CatalogModel, raw: string, enabled: boolean): void => {
    const id = keyText(model.get("id")) ?? "";
    if (enabled && !avoid(raw) && !avoid(id) && !model.has("usage_usd_per_million"))
      missing.add(id);
  };
  if (pairs !== undefined && pairs.length > 0) {
    const names = new Set(models.flatMap(modelNames).map(norm));
    const providers = new Set(metered.map((pool) => norm(keyText(pool.get("id")) ?? "")));
    for (const pair of pairs) {
      const at = pair.indexOf(":");
      const provider = at < 0 ? "" : pair.slice(0, at);
      const raw = pair.slice(at + 1);
      if (badPair(pair, provider, strip(raw), names, resolve)) continue;
      const model = resolve(raw, true, true)[0];
      if (model === undefined || avoid(raw) || avoid(keyText(model.get("id")) ?? "")) continue;
      active.add(model);
      record(model, raw, model.get("pay_per_use") === true || providers.has(norm(provider)));
    }
  } else {
    for (const model of models) {
      const id = keyText(model.get("id")) ?? "";
      if (avoid(id)) continue;
      if (model.get("rating") === "rated" && model.has("source")) active.add(model);
      record(model, id, model.get("pay_per_use") === true);
    }
    for (const raw of configuredMetered(metered)) {
      const model = resolve(raw, true, true)[0];
      if (model !== undefined) record(model, raw, true);
    }
  }
  return [
    ...staleWarnings(active, catalog, assets, day, full),
    ...[...missing]
      .sort()
      .map(
        (id) =>
          `pay_per_use model ${id} lacks usage_usd_per_million; add usage_usd_per_million to ${id} in catalog.local.yaml or catalog.yaml`,
      ),
  ];
}

export const availablePairs = (raw: string): string[] => raw.split(",").map(strip).filter(Boolean);

export function availabilityLines(
  pairs: readonly string[],
  assets: YamlMap,
  catalog: YamlMap,
  localIds: readonly string[],
  full: boolean,
): string[] {
  if (pairs.length === 0) return [];
  const models = catalogModels(catalog);
  const resolve = resolver(catalog);
  const names = new Set(models.flatMap(modelNames).map(norm));
  const canon = (raw: string): string =>
    norm(keyText(resolve(raw, true, true)[0]?.get("id")) ?? raw);
  const notes: Note[] = [];
  const offered = new Map<string, Set<string>>();
  const providers = pools(assets);
  for (const pair of pairs) {
    const at = pair.indexOf(":");
    const provider = at < 0 ? "" : pair.slice(0, at);
    const mid = strip(pair.slice(at + 1));
    if (badPair(pair, provider, mid, names, resolve)) {
      const shown = PRINTABLE.test(pair) ? pair : pyRepr(pair);
      notes.push([
        "--available entry is not provider:model; ignored",
        shown,
        `[note] --available entry ${shown} is not provider:model; ignored`,
      ]);
      continue;
    }
    const [model, ambiguous] = resolve(mid, true, true);
    if (model === undefined && !ambiguous)
      notes.push([
        "uncataloged model in --available; run references/research-unrated.md",
        pair,
        `[note] --available model ${pair} is not in catalog; run references/research-unrated.md`,
      ]);
    const key = norm(provider);
    const seen = offered.get(key) ?? new Set<string>();
    seen.add(norm(keyText(model?.get("id")) ?? mid));
    offered.set(key, seen);
  }
  for (const row of providers) {
    const id = keyText(row.get("id")) ?? "";
    if (!offered.has(norm(id)))
      notes.push([
        "assets provider has no available model in --available",
        id,
        `[note] assets provider ${id} has no available model in --available`,
      ]);
  }
  const all = new Set([...offered.values()].flatMap((seen) => [...seen]));
  for (const id of localIds) {
    if (!all.has(canon(id)))
      notes.push([
        "catalog.local.yaml model is not in the available list",
        id,
        `[note] catalog.local.yaml model ${id} is not in the available list`,
      ]);
  }
  notes.push(...followupNotes(assets.get("followups"), offered, all, names, canon));
  return render(notes, full);
}
