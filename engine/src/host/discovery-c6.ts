import type { YamlMap } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { casefold } from "../plan-catalog/states.ts";
import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import type { DiscoveryCache } from "./discovery.ts";

export type CrossFamilyC6Context = {
  freshCache: DiscoveryCache;
  harness: string | undefined;
  excludeProviders: readonly string[];
};
type EvalOpts = {
  c6: CrossFamilyC6Context;
  assets: YamlMap;
  catalog: models.Catalog;
  resolve: models.Resolve;
  now: models.Now;
  implementer: string;
  complexity: string;
  risk: string;
  offeredPairs: readonly string[];
  canonicalProvider: (id: string) => string;
};

const pairOf = (p: string): [string, string] | undefined => {
  const c = p.indexOf(":");
  return c > 0 ? [p.slice(0, c), p.slice(c + 1)] : undefined;
};

/** Skip advisory notes on malformed `--available` pairs or unconditional `select` role errors. */
export function skipExplicitAdvisory(
  cmd: string,
  argv: readonly string[],
  pairs: readonly string[],
  role?: string,
  impl?: string,
): boolean {
  const bad = pairs.some((p) => {
    const sp = pairOf(p);
    const pr = sp?.[0] ?? "";
    const ok = sp !== undefined && !pr.includes(" ") && !pr.includes("\t");
    return !ok || sp[1].trim() === "" || p.includes(";");
  });
  if (pairs.length === 0 || bad) return true;
  if (cmd !== "select") return false;
  const hasCoord = argv.some((t) => t === "--coordination" || t.startsWith("--coordination="));
  if (role === "orchestrator") return impl !== undefined || !hasCoord;
  const badImpl = role === "implementer" && impl !== undefined;
  return badImpl || (role === "reviewer" && impl === undefined);
}

/** Pools in a fresh cache whose rated models belong solely to the implementer's family. */
export function implementerOnlyPools(
  fresh: DiscoveryCache,
  implementer: string,
  canon: (id: string) => string,
  assetsPath?: string,
): string[] {
  let cat: models.Catalog;
  try {
    const p = skillFile("catalog.yaml");
    cat =
      assetsPath !== undefined
        ? models.loadCatalog(p, assetsPath)
        : models.loadCatalog(p, "", () => undefined);
  } catch {
    return [];
  }
  const fam = models.family(models.resolveImplementer(cat, implementer));
  if (fam === undefined) return [];
  const res = models.resolver(cat);
  return fresh.providers
    .filter((p) => {
      if (!p.can_run_child || p.models.length === 0) return false;
      const ms = p.models.flatMap((m) => {
        const hit = res(m, true, true)[0];
        return hit !== undefined ? [hit] : [];
      });
      const fams = models.families(ms);
      return fams.size === 1 && fams.has(fam);
    })
    .map((p) => canon(p.id));
}

// C6 is native-only. Keep compact UTC offsets out of the shared Python 3.10 quota parser.
const compact = pythonRegex(String.raw`[+-][0-9]{4}\Z`);
const nonAscii = pythonRegex(String.raw`[^\x00-\x7f]`);
const ambiguous = pythonRegex("[İıſK]");

class UncertainField extends Error {}

function exhausted(scope: YamlMap, now: models.Now): boolean {
  const status = scope.has("status") ? scope.get("status") : "ok";
  if (status === "ok" || status === "low") return false;
  if (status !== "exhausted") throw new UncertainField("status");
  const raw = scope.get("exhausted_until");
  const text = typeof raw === "string" ? raw.trim() : "";
  const normalized = compact.test(text)
    ? new Map(scope).set("exhausted_until", text.slice(0, -2) + ":" + text.slice(-2))
    : scope;
  try {
    // A parsed Python None is a known result. Only an unsupported reading throws.
    return models.scopeState(normalized, now).status === "exhausted";
  } catch {
    const field = models.truthy(raw) ? "exhausted_until" : "resets_at";
    throw new UncertainField(scope.has("windows") ? field + " or windows[].resets_at" : field);
  }
}

export function uncertainC6(field: string): string[] {
  return [
    "error: cannot verify cross-family availability for " + field,
    "action: rerun select without --available, pass --exclude-provider <id> to narrow, or correct assets.yaml",
  ];
}

function available(
  pool: YamlMap,
  mid: string,
  model: models.CatalogModel,
  now: models.Now,
  av: models.Avoid,
): boolean {
  if (pool.get("policy") === "avoid" || pool.get("pay_per_use") === true) return false;
  const group = models.modelGroup(pool, mid, model);
  if (models.modelPolicy(pool, mid, model, group, av) === "avoid") return false;
  if (exhausted(pool, now)) return false;
  if (group === undefined) return true;
  const lock = models.modelLock(group, mid, model, now);
  return !(lock?.until !== undefined && !lock.expired) && !exhausted(group, now);
}

function harnessAllow(assets: YamlMap, h: string | undefined): Set<string> | undefined {
  const hs = assets.get("harnesses");
  if (!(hs instanceof Map) || h === undefined) return undefined;
  for (const k of hs.keys()) {
    const v = hs.get(k);
    const hp = casefold(k) === casefold(h) && v instanceof Map ? v.get("providers") : null;
    if (hp instanceof Map) return new Set([...hp.keys()].map(casefold));
  }
  return undefined;
}

/** Guard C6 (§5.6): hold engine-answered same-family review when fresh verified cache proves another family. */
export function evaluateC6Guard(o: EvalOpts): string[] | undefined {
  const { c6, assets, catalog, resolve, now, offeredPairs, canonicalProvider: canon } = o;
  const authorFam = models.family(models.resolveImplementer(catalog, o.implementer));
  if (authorFam === undefined) return undefined;
  const av = models.avoidMatch(assets, resolve);
  const floor = models.authorFloor(catalog, assets, o.implementer, o.risk, o.complexity);
  const emerg = models.emergencyEfforts(catalog);
  const hSet = harnessAllow(assets, c6.harness);
  // Avoid folding an ambiguous cache spelling into an unrelated ASCII alias.
  const providerKey = (id: string): string => {
    const name = id.trim();
    if (ambiguous.test(name)) return name;
    return nonAscii.test(name) ? name.toLowerCase() : casefold(canon(name));
  };
  const excl = new Set(c6.excludeProviders.map(providerKey));
  const offered = new Set(
    offeredPairs.flatMap((p) => {
      const sp = pairOf(p);
      return sp !== undefined ? [`${providerKey(sp[0])}:${sp[1].trim().toLowerCase()}`] : [];
    }),
  );
  const omitted: string[] = [];
  const uncertain: string[] = [];
  models.checkView(assets);
  const pools = models.pools(assets);
  const check = (id: string, mid: string): boolean => {
    const key = providerKey(id);
    if (excl.has(key) || (hSet !== undefined && !hSet.has(key))) return false;
    if (offered.has(key + ":" + mid.trim().toLowerCase())) return false;
    const [model, amb] = resolve(mid, true, true);
    if (amb || model === undefined || model.get("coordinator") === true) return false;
    if (model.get("rating") === "unrated" || model.get("cost") === "emergency") return false;
    const family = models.family(model);
    if (family === undefined || family === authorFam || av(mid)) return false;
    if (ambiguous.test(id)) throw new UncertainField("id");
    // Configured provider IDs and aliases are ASCII. A non-ASCII cache ID
    // cannot name one and therefore gets the ordinary unconfigured defaults.
    const configured = nonAscii.test(key) ? undefined : models.providerConfig(pools, key);
    const pool: YamlMap = configured ?? new Map();
    return (
      models.hasEffort(model, floor, models.instanceBlocked(pool, emerg, mid, model, resolve)) &&
      available(pool, mid, model, now, av)
    );
  };
  for (const provider of c6.freshCache.providers) {
    if (!provider.can_run_child || !provider.models.length) continue;
    let failure: string | undefined;
    // A readable sibling model can prove the omission even after a failed group lookup.
    const proven = provider.models.some((mid) => {
      try {
        return check(provider.id, mid);
      } catch (error) {
        failure =
          error instanceof UncertainField ? provider.id + " (" + error.message + ")" : provider.id;
        return false;
      }
    });
    if (proven) omitted.push(provider.id);
    else if (failure !== undefined) uncertain.push(failure);
  }
  if (!omitted.length) return uncertain.length ? uncertainC6(uncertain.join(", ")) : undefined;
  const h = c6.harness ?? c6.freshCache.harness;
  return [
    `error: partial --available forces same-family review while fresh ${h} discovery has runnable cross-family pool(s): ${omitted.join(", ")}`,
    `action: rerun select without --available to use full ${h} discovery (or include ${omitted.join(", ")} in --available, or pass --exclude-provider <id> to narrow)`,
  ];
}
