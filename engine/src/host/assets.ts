import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { validPrefixes } from "../commands/plans/state-prefixes.ts";
import { deferNow } from "../commands/shared/result.ts";
import { mergePreferences, parseAssets, preference } from "../core/assets.ts";
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { casefold, defaultStatePrefixes, fold } from "../plan-catalog/states.ts";
import {
  admit,
  ASCII,
  assetsText,
  HARNESS_ID,
  interpreted,
  plainNode,
  PROVIDER_ID,
  SEPARATORS,
} from "./text.ts";
import { openThread } from "./thread.ts";
import type { AssetsView, HostInput } from "./types.ts";

const MAX_BYTES = 1024 * 1024;
const SECTIONS = new Set(["version", "updated", "preferences", "providers", "followups"]);

/** `_repo_key`, for a name `os.path.normpath` cannot rewrite. */
function baseName(raw: string): string {
  const parts = strip(interpreted(raw))
    .split(SEPARATORS)
    .filter((part) => part !== "");
  const last = parts.at(-1);
  if (last === undefined || parts.some((part) => part === "." || part === ".."))
    return deferNow("repository name os.path.normpath would rewrite");
  return last;
}

/** `_repo_aliases`: chains are closed; an entry Python drops, a cycle or a repeated name defers. */
function repoAliases(value: YamlValue | undefined): Map<string, string> {
  const direct = new Map<string, string>();
  if (value === undefined || value === null) return direct;
  if (!(value instanceof Map)) return deferNow("repo_aliases is not a mapping");
  for (const [old, next] of Array.from(value)) {
    if (typeof old !== "string" || typeof next !== "string" || strip(old) === "")
      return deferNow("invalid repo alias");
    const [from, to] = [baseName(old), baseName(next)];
    if (to === "unknown" || direct.has(from)) deferNow("invalid or repeated repo alias");
    direct.set(from, to);
  }
  const closed = new Map<string, string>();
  for (const [from, to] of Array.from(direct)) {
    const seen = new Set([from]);
    let end = to;
    for (let next = direct.get(end); next !== undefined; next = direct.get(end)) {
      if (seen.has(end)) deferNow("repo alias cycle");
      seen.add(end);
      end = next;
    }
    closed.set(from, end);
  }
  return closed;
}

type Pool = { id: string; aliases: YamlValue | undefined };

/** The pools with an ID; a repeated one makes `effective_asset_view` raise. */
export function poolsOf(value: YamlValue | undefined): Pool[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return deferNow("providers is not a list");
  const pools = value.map((pool) => {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    if (!(pool instanceof Map) || typeof id !== "string" || id === "")
      return deferNow("a provider without an ID");
    return { id, aliases: pool.get("aliases") };
  });
  if (new Set(pools.map((p) => casefold(p.id))).size !== pools.length)
    deferNow("providers repeat an ID");
  return pools;
}

type Targets = Map<string | undefined, Map<string, Set<string>>>;

/** `_alias_targets`: scope (`undefined` for every harness) to alias to the pools that claim it. */
function aliasTargets(pools: readonly Pool[]): Targets {
  const targets: Targets = new Map();
  const add = (scope: string | undefined, names: YamlValue, pool: string): void => {
    if (!Array.isArray(names)) return deferNow("invalid provider aliases");
    for (const name of names) {
      if (typeof name !== "string" || !PROVIDER_ID.test(name))
        return deferNow("invalid provider aliases");
      const byAlias = targets.get(scope) ?? new Map<string, Set<string>>();
      const key = casefold(name);
      byAlias.set(key, (byAlias.get(key) ?? new Set()).add(pool));
      targets.set(scope, byAlias);
    }
  };
  for (const { id, aliases } of pools) {
    if (aliases === undefined) continue;
    if (!(aliases instanceof Map)) add(undefined, aliases, id);
    else
      for (const [scope, names] of Array.from(aliases)) {
        if (!HARNESS_ID.test(scope)) deferNow("invalid provider alias scope");
        add(scope, typeof names === "string" ? [names] : names, id);
      }
  }
  return targets;
}

function canonical(
  pools: readonly Pool[],
  targets: Targets,
  input: HostInput,
  provider: string,
): string {
  const { harness } = openThread(input);
  const key = casefold(interpreted(provider));
  const own = pools.find((pool) => casefold(pool.id) === key)?.id;
  const found = new Set<string>();
  const claim = (scope: string | undefined): void => {
    for (const pool of targets.get(scope)?.get(key) ?? []) found.add(pool);
  };
  claim(undefined);
  if (harness !== undefined) claim(harness);
  if (found.size > 0 && own !== undefined) found.add(own);
  if (found.size === 0 && harness === undefined && own === undefined)
    for (const scope of targets.keys()) claim(scope);
  if (found.size > 1) deferNow("ambiguous provider alias");
  return [...found][0] ?? own ?? provider;
}

export function openAssets(input: HostInput, asciiOnly = false, trackDecimals = false): AssetsView {
  const path = resolve(input.cwd, input.assetsPath);
  const info = lstatSync(path);
  if (!info.isFile() || info.size > MAX_BYTES) deferNow("assets file is a link or special file");
  const text = assetsText(readFileSync(path));
  if (asciiOnly && !ASCII.test(text)) deferNow("assets need plain ASCII");
  const loaded = parseAssets(text, path, plainNode, trackDecimals);
  if (!loaded.ok) return deferNow("assets are not a mapping");
  return assetView(input, loaded.assets);
}

export function assetView(input: HostInput, assets: YamlMap): AssetsView {
  const scopes = assets.get("harnesses");
  if (
    ![...assets.keys()].every(
      (key) =>
        SECTIONS.has(key) || (key === "harnesses" && scopes instanceof Map && scopes.size === 0),
    )
  )
    deferNow("assets hold a section that is not modelled");
  admit(assets);
  if (assets.has("preferences") && !(assets.get("preferences") instanceof Map))
    deferNow("preferences is not a mapping");
  const state = preference(assets, "plans.state");
  if (state !== undefined && state !== "markdown") deferNow("plans.state is not markdown");
  const prefixes =
    validPrefixes(preference(assets, "board.state_prefixes")) ?? defaultStatePrefixes;
  const aliases = repoAliases(preference(assets, "ledger.repo_aliases"));
  const pools = poolsOf(assets.get("providers"));
  const followups = assets.get("followups");
  // Validated whole when opened: a bad alias stops Python before any answer.
  const targets = aliasTargets(pools);
  return {
    raw: assets,
    followups:
      !(followups === undefined || followups === null) &&
      !(Array.isArray(followups) && followups.length === 0),
    board: {
      prefixes,
      folded: fold(prefixes),
      unblocks: preference(assets, "plans.warn_blocked_without_friction") !== false,
      threadIdMax: preference(assets, "board.thread_id_max_chars"),
    },
    repoKey: (name) => {
      const key = baseName(name);
      return aliases.get(key) ?? key;
    },
    canonicalProvider: (id) => canonical(pools, targets, input, id),
  };
}

// Harness preferences affect commands. Storage uses the unscoped file.
export function effectivePreferences(raw: YamlMap, input: HostInput): YamlMap {
  const { harness } = openThread(input);
  const scopes = raw.get("harnesses");
  const scope = harness !== undefined && scopes instanceof Map ? scopes.get(harness) : undefined;
  if (!(scope instanceof Map)) return raw;
  const providers = scope.get("providers");
  if (providers instanceof Map && providers.size > 0)
    deferNow("harness provider overrides need Python");
  const overlay = scope.get("preferences");
  if (!(overlay instanceof Map) || overlay.size === 0) return raw;
  const preferences = new Map(overlay);
  // Python keeps these approvals and the model avoid list shared across harnesses.
  for (const key of ["models", "approved_emergency", "approved_fast"]) preferences.delete(key);
  if (preferences.get("retro") === null) preferences.delete("retro");
  if (!(preferences.get("review") instanceof Map)) preferences.delete("review");
  const result = new Map(raw);
  result.set("preferences", mergePreferences(raw.get("preferences"), preferences));
  return result;
}
