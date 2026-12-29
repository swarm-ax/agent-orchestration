// Inline discovery notes from check_available_notes, for assets with unambiguous aliases and no
// harness overlays. The effective view keeps the offered provider spelling in this case.
import { pyRepr } from "../../core/entry.ts";
import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { HARNESS_ID, PROVIDER_ID } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  catalogModels,
  keyText,
  modelNames,
  type CatalogModel,
} from "../../reviewer-selection/catalog.ts";
import { pools } from "../../reviewer-selection/exposed.ts";
import { resolver, type Resolve } from "../../reviewer-selection/resolve.ts";
import { norm } from "../../reviewer-selection/text.ts";
import { deferNow } from "../selection/types.ts";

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

function guardHygiene(model: CatalogModel, providers: readonly YamlMap[], key: string): void {
  const nonRatedSource = model.get("rating") !== "rated" && model.has("source");
  const metered =
    model.get("pay_per_use") === true ||
    providers.some(
      (row) => row.get("pay_per_use") === true && norm(keyText(row.get("id")) ?? "") === key,
    );
  if (nonRatedSource || (metered && !model.has("usage_usd_per_million")))
    deferNow("availability-dependent catalog hygiene needs Python");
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
    if (model !== undefined) guardHygiene(model, providers, key);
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
