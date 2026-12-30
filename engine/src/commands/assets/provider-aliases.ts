import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { aliasOwners, aliasTargets, type AliasTargets } from "../../host/harness-view.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";

type Env = Readonly<Record<string, string | undefined>>;

export function detectHarness(env: Env, capabilities = false): string | undefined {
  const explicit = strip(env.AGENT_ORCHESTRATION_HARNESS ?? "");
  if (explicit !== "") return explicit;
  const t3 = strip(env.T3CODE_THREAD_ID ?? "");
  if (capabilities || t3 !== "") return "t3";
  const codex = strip(env.CODEX_THREAD_ID ?? "");
  return codex !== "" ? "codex" : undefined;
}

type AliasIndex = { targets: AliasTargets; byFold: Map<string, string> };
function buildAliasIndex(providers: readonly YamlValue[], strictIds = true): AliasIndex {
  const byFold = new Map<string, string>();
  const pools: { id: string; aliases: YamlValue | undefined }[] = [];
  for (const entry of providers) {
    const id = entry instanceof Map ? entry.get("id") : undefined;
    if (!(entry instanceof Map) || typeof id !== "string" || id === "") continue;
    if (strictIds && !PROVIDER_ID.test(id)) deferNow("invalid provider id");
    const folded = casefold(id);
    if (byFold.has(folded)) deferNow("duplicate provider id");
    byFold.set(folded, id);
    pools.push({ id, aliases: entry.get("aliases") });
  }
  return { targets: aliasTargets(pools), byFold };
}
function validateAliasIndex(idx: AliasIndex, harness: string | undefined): void {
  for (const [scope, byAlias] of Array.from(idx.targets)) {
    const active = scope === undefined || scope === harness;
    for (const [aliasKey, owners] of Array.from(byAlias)) {
      if (owners.size > 1) deferNow("ambiguous provider alias");
      if (
        active &&
        aliasOwners(idx.targets, harness, aliasKey).size +
          Number(idx.byFold.has(aliasKey) && !owners.has(idx.byFold.get(aliasKey) as string)) >
          1
      )
        deferNow("ambiguous provider alias");
    }
  }
}
export function resolvePoolIdForHarness(assets: YamlMap, pid: string, harness?: string): string {
  const providers = assets.get("providers");
  if (!Array.isArray(providers)) return pid;
  const idx = buildAliasIndex(providers);
  validateAliasIndex(idx, harness);
  return resolveIndexed(idx, pid, harness);
}
function resolveIndexed(
  idx: AliasIndex,
  pid: string,
  harness?: string,
  unscoped?: Set<string>,
): string {
  const key = casefold(pid);
  const found = aliasOwners(idx.targets, harness, key);
  const own = idx.byFold.get(key);
  if (found.size > 0 && own !== undefined) found.add(own);
  if (found.size > 1) deferNow("ambiguous provider alias");
  if (found.size === 1) return [...found][0] as string;
  if (harness === undefined && own === undefined) {
    const scoped = new Set<string>();
    for (const byAlias of idx.targets.values())
      for (const owner of byAlias.get(key) ?? []) scoped.add(owner);
    if (scoped.size > 1) {
      if (!unscoped) deferNow("unscoped provider alias");
      unscoped.add(key);
    }
    if (scoped.size === 1) return [...scoped][0] as string;
  }
  return own ?? pid;
}
/** Project only the aliases visible to this caller. The source document keeps every scope. */
export function scopedProviders(
  assets: YamlMap,
  harness?: string,
  unscoped?: Set<string>,
): YamlMap {
  const rows = assets.get("providers");
  if (!Array.isArray(rows) || !rows.some((p) => p instanceof Map && p.has("aliases")))
    return assets;
  const idx = buildAliasIndex(rows, unscoped === undefined);
  validateAliasIndex(idx, harness);
  const names = new Map<string, YamlValue[]>();
  for (const [scope, aliases] of Array.from(idx.targets)) {
    if (scope !== undefined && harness !== undefined && scope !== harness) continue;
    for (const key of aliases.keys()) {
      if (idx.byFold.has(key)) continue;
      const id = resolveIndexed(idx, key, harness, unscoped);
      if (unscoped?.has(key) === true) continue;
      const list = names.get(id) ?? [];
      if (!list.includes(key)) list.push(key);
      names.set(id, list);
    }
  }
  const projected = rows.map((row): YamlValue => {
    if (!(row instanceof Map) || !row.has("aliases")) return row;
    const id = row.get("id");
    if (typeof id !== "string" || !id) {
      if (unscoped) return new Map(row).set("aliases", []);
      deferNow("invalid provider id");
    }
    return new Map(row).set("aliases", names.get(id) ?? []);
  });
  return new Map(assets).set("providers", projected);
}
