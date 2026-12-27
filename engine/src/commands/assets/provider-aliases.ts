import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { HARNESS_ID, PROVIDER_ID } from "../../host/text.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";

type Env = Readonly<Record<string, string | undefined>>;

export function detectHarness(env: Env): string | undefined {
  const explicit = strip(env.AGENT_ORCHESTRATION_HARNESS ?? "");
  if (explicit !== "") return explicit;
  const t3 = strip(env.T3CODE_THREAD_ID ?? "");
  if (t3 !== "") return "t3";
  const codex = strip(env.CODEX_THREAD_ID ?? "");
  return codex !== "" ? "codex" : undefined;
}

function addAlias(
  targets: Map<string | undefined, Map<string, Set<string>>>,
  scope: string | undefined,
  names: YamlValue,
  poolId: string,
): void {
  if (!Array.isArray(names)) deferNow("invalid provider aliases");
  for (const name of names) {
    if (typeof name !== "string" || !PROVIDER_ID.test(name)) deferNow("invalid provider aliases");
    const byAlias = targets.get(scope) ?? new Map<string, Set<string>>();
    const key = casefold(name);
    byAlias.set(key, (byAlias.get(key) ?? new Set<string>()).add(poolId));
    targets.set(scope, byAlias);
  }
}
type AliasIndex = {
  targets: Map<string | undefined, Map<string, Set<string>>>;
  byFold: Map<string, string>;
};
function buildAliasIndex(providers: readonly YamlValue[]): AliasIndex {
  const targets = new Map<string | undefined, Map<string, Set<string>>>();
  const byFold = new Map<string, string>();
  for (const entry of providers) {
    const id = entry instanceof Map ? entry.get("id") : undefined;
    if (!(entry instanceof Map) || typeof id !== "string" || id === "") continue;
    if (!PROVIDER_ID.test(id)) deferNow("invalid provider id");
    const folded = casefold(id);
    if (byFold.has(folded)) deferNow("duplicate provider id");
    byFold.set(folded, id);
    const aliases = entry.get("aliases");
    if (aliases === undefined) continue;
    if (!(aliases instanceof Map)) addAlias(targets, undefined, aliases, id);
    else
      for (const [scope, raw] of Array.from(aliases)) {
        if (!HARNESS_ID.test(scope)) deferNow("invalid provider alias scope");
        addAlias(targets, scope, typeof raw === "string" ? [raw] : raw, id);
      }
  }
  return { targets, byFold };
}
function validateAliasIndex(idx: AliasIndex, harness: string | undefined): void {
  for (const [scope, byAlias] of Array.from(idx.targets)) {
    const active = scope === undefined || scope === harness;
    for (const [aliasKey, owners] of Array.from(byAlias)) {
      if (owners.size > 1) deferNow("ambiguous provider alias");
      if (
        active &&
        lookupAliasOwners(idx, aliasKey, harness).size +
          Number(idx.byFold.has(aliasKey) && !owners.has(idx.byFold.get(aliasKey) as string)) >
          1
      )
        deferNow("ambiguous provider alias");
    }
  }
}
function lookupAliasOwners(idx: AliasIndex, key: string, harness: string | undefined): Set<string> {
  const out = new Set<string>();
  const first = idx.targets.get(undefined)?.get(key);
  if (first !== undefined) for (const owner of first) out.add(owner);
  if (harness !== undefined) {
    const second = idx.targets.get(harness)?.get(key);
    if (second !== undefined) for (const owner of second) out.add(owner);
  }
  return out;
}
export function resolvePoolIdForHarness(assets: YamlMap, pid: string, harness?: string): string {
  const providers = assets.get("providers");
  if (!Array.isArray(providers)) return pid;
  const idx = buildAliasIndex(providers);
  validateAliasIndex(idx, harness);
  return resolveIndexed(idx, pid, harness);
}
function resolveIndexed(idx: AliasIndex, pid: string, harness?: string): string {
  const key = casefold(pid);
  const found = lookupAliasOwners(idx, key, harness);
  const own = idx.byFold.get(key);
  if (found.size > 0 && own !== undefined) found.add(own);
  if (found.size > 1) deferNow("ambiguous provider alias");
  if (found.size === 1) return [...found][0] as string;
  if (harness === undefined && own === undefined) {
    const scoped = new Set<string>();
    for (const byAlias of idx.targets.values())
      for (const owner of byAlias.get(key) ?? []) scoped.add(owner);
    if (scoped.size > 1) deferNow("unscoped provider alias");
    if (scoped.size === 1) return [...scoped][0] as string;
  }
  return own ?? pid;
}
/** Project only the aliases visible to this caller. The source document keeps every scope. */
export function scopedProviders(assets: YamlMap, harness?: string): YamlMap {
  const rows = assets.get("providers");
  if (!Array.isArray(rows) || !rows.some((p) => p instanceof Map && p.has("aliases")))
    return assets;
  const idx = buildAliasIndex(rows);
  validateAliasIndex(idx, harness);
  const names = new Map<string, YamlValue[]>();
  for (const [scope, aliases] of Array.from(idx.targets)) {
    if (scope !== undefined && harness !== undefined && scope !== harness) continue;
    for (const key of aliases.keys()) {
      if (idx.byFold.has(key)) continue;
      const id = resolveIndexed(idx, key, harness);
      const list = names.get(id) ?? [];
      if (!list.includes(key)) list.push(key);
      names.set(id, list);
    }
  }
  const projected = rows.map((row): YamlValue => {
    if (!(row instanceof Map) || !row.has("aliases")) return row;
    const id = row.get("id");
    if (typeof id !== "string" || !id) deferNow("invalid provider id");
    return new Map(row).set("aliases", names.get(id) ?? []);
  });
  return new Map(assets).set("providers", projected);
}
