// The host settings a reviewer ranking reads only in their plain form: the harness view of the pools
// (`orch_harness.py`) with global provider aliases, and the default preferences.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { PyFloat, type PyObject } from "../commands/landing/forge/py-json.ts";
import { preference, type YamlMap, type YamlValue } from "../core/entry.ts";
import type { Row } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { casefold } from "../reviewer-selection/text.ts";
import { skillFile } from "../skill-dir.ts";
import { emergencyGrants } from "./reviewer-grants.ts";
import { deferNow } from "./types.ts";

const PROVIDER_ID = pythonRegex(String.raw`^[A-Za-z0-9_-]+\Z`);

/** `HarnessAssets`' global alias map: lowercased alias to the one pool it names. */
function aliasMap(pools: readonly YamlValue[]): Map<string, string> {
  const found = new Map<string, string>();
  const ids = new Set<string>();
  for (const pool of pools) {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    if (typeof id === "string") ids.add(id.toLowerCase());
  }
  for (const pool of pools) {
    if (!(pool instanceof Map) || !pool.has("aliases")) continue;
    const [id, aliases] = [pool.get("id"), pool.get("aliases")];
    if (typeof id !== "string" || !Array.isArray(aliases))
      return deferNow("provider aliases by harness");
    for (const alias of aliases) {
      if (typeof alias !== "string" || !PROVIDER_ID.test(alias))
        deferNow("an invalid provider alias");
      const key = alias.toLowerCase();
      if (ids.has(key) || (found.get(key) ?? id) !== id) deferNow("an ambiguous provider alias");
      found.set(key, id);
    }
  }
  return found;
}

export type View = {
  /** The pools without their aliases, as the readers that do not build the view take them. */
  assets: YamlMap;
  /** An offer under the pool its provider names; the offered spelling stays the dispatch route. */
  shared: (pair: string) => string;
  /** `HarnessAssets.canonical_provider`: alias or case-insensitive pool ID to canonical pool ID. */
  poolId: (provider: string) => string;
  /** The ledger with each provider alias read as its pool, as Python's cooldown reader does. */
  rows: readonly Row[];
};

/** The harness view where only global provider aliases shape it, else a defer. */
export function viewed(assets: YamlMap, rows: readonly Row[]): View {
  if (assets.has("harnesses")) deferNow("per-harness settings");
  const pools = assets.get("providers");
  const aliases = Array.isArray(pools) ? aliasMap(pools) : new Map<string, string>();
  const ids = new Map<string, string>();
  for (const pool of Array.isArray(pools) ? pools : []) {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    if (typeof id === "string" && id !== "") {
      const key = casefold(id);
      if (!ids.has(key)) ids.set(key, id);
    }
  }
  const poolId = (provider: string): string => {
    const key = casefold(provider);
    return aliases.get(key) ?? ids.get(key) ?? provider;
  };
  if (!Array.isArray(pools) || aliases.size === 0)
    return { assets, shared: (pair) => pair, poolId, rows };
  const pooled = (row: Row): Row => {
    const { provider } = row;
    const pool = typeof provider === "string" ? aliases.get(provider.toLowerCase()) : undefined;
    return pool === undefined ? row : { ...row, provider: pool };
  };
  const bare = pools.map((pool) => {
    if (!(pool instanceof Map)) return pool;
    const copy: YamlMap = new Map();
    for (const [key, value] of pool) if (key !== "aliases") copy.set(key, value);
    return copy;
  });
  const shared = (pair: string) => {
    const at = pair.indexOf(":");
    const pool = aliases.get(pair.slice(0, at).toLowerCase());
    return pool === undefined ? pair : `${pool}${pair.slice(at)}`;
  };
  return { assets: new Map(assets).set("providers", bare), shared, poolId, rows: rows.map(pooled) };
}

/**
 * Whether either catalog writes this whole number as a decimal (`57.0`). The YAML read here forgets
 * it, and Python keeps it on a receipt.
 */
function writtenAsDecimal(value: number, plansDir: string): boolean {
  const literal = pythonRegex(String.raw`(?<![0-9.])${value}\.0+(?![0-9])`);
  const files = [skillFile("catalog.yaml"), join(dirname(plansDir), "catalog.local.yaml")];
  return files.some((file) => existsSync(file) && literal.test(readFileSync(file, "utf8")));
}

/** The configuration Python reads here: defaults only, and the emergency approvals of this call. */
export function requireDefaults(
  ...[assets, catalog, call]: Parameters<typeof emergencyGrants>
): ReturnType<typeof emergencyGrants> {
  for (const name of ["quota", "select", "selection", "below_tier"])
    if (preference(assets, name) !== undefined) deferNow(`a ${name} preference`);
  const pools = assets.get("providers");
  for (const pool of Array.isArray(pools) ? pools : [])
    if (pool instanceof Map && pool.has("max_concurrent")) deferNow("instance caps");
  const fast = preference(assets, "approved_fast") ?? [];
  if (!Array.isArray(fast)) deferNow("unreadable approvals");
  if (fast.some((entry) => entry instanceof Map && (entry.has("until") || entry.has("when"))))
    deferNow("a pending grant");
  return emergencyGrants(assets, catalog, call);
}

/** `score_breakdown` without measurements, by rung in candidate order. */
export function scores(
  rated: readonly (readonly [string, number])[],
  plansDir: string,
): Map<string, PyObject> {
  const found = new Map<string, PyObject>();
  for (const [rung, capability] of rated) {
    if (found.has(rung)) continue;
    const whole = Number.isInteger(capability);
    if (whole && writtenAsDecimal(capability, plansDir))
      deferNow("a whole score written as a decimal");
    const written = whole ? capability : new PyFloat(capability);
    found.set(rung, new Map([["capability", written]]));
  }
  return found;
}

/**
 * Whether spare capacity on this pool counts (`surplus`). A tier `_service_tier` could grant, with
 * its advisories, defers. A metered pool is skipped before this.
 */
export function spendsSpare(assets: YamlMap, pool: YamlMap): boolean {
  const tier = pool.get("service_tier");
  const approved = preference(assets, "approved_fast") ?? [];
  const granted = !Array.isArray(approved) || approved.length > 0;
  if (tier === "fast" || (tier === "fast-when-approved" && granted))
    deferNow("a fast service tier");
  return tier !== "fast-when-approved" && tier !== "ultrafast";
}

export function requireImplementerDefaults(given: YamlMap): void {
  if (
    preference(given, "implementer_family") !== undefined ||
    preference(given, "history") !== undefined
  )
    deferNow("configured implementer history");
}
