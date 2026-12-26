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

function exhausted(scope: YamlMap, now: models.Now): boolean {
  const status = scope.has("status") ? scope.get("status") : "ok";
  if (status === "ok" || status === "low") return false;
  if (status !== "exhausted") throw new models.Defer("unrecognized quota status");
  const raw = scope.get("exhausted_until");
  if (raw === undefined || raw === null)
    return models.scopeState(scope, now).status === "exhausted";
  if (typeof raw !== "string") throw new models.Defer("invalid exhausted_until");
  const text = raw.trim();
  const stamp = compact.test(text) ? text.slice(0, -2) + ":" + text.slice(-2) : text;
  if (models.parseTime(stamp, now) === undefined) throw new models.Defer("invalid exhausted_until");
  return (
    models.scopeState(new Map(scope).set("exhausted_until", stamp), now).status === "exhausted"
  );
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
  for (const [k, v] of hs) {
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
  const check = (id: string, mids: readonly string[]): boolean => {
    const key = providerKey(id);
    if (excl.has(key) || (hSet !== undefined && !hSet.has(key))) return false;
    return mids.some((mid) => {
      if (offered.has(key + ":" + mid.trim().toLowerCase())) return false;
      const [model, amb] = resolve(mid, true, true);
      if (amb || model === undefined || model.get("coordinator") === true) return false;
      if (model.get("rating") === "unrated" || model.get("cost") === "emergency") return false;
      const family = models.family(model);
      if (family === undefined || family === authorFam || av(mid)) return false;
      if (ambiguous.test(id)) throw new models.Defer("ambiguous discovery provider");
      // Configured provider IDs and aliases are ASCII. A non-ASCII cache ID
      // cannot name one and therefore gets the ordinary unconfigured defaults.
      const configured = nonAscii.test(key) ? undefined : models.providerConfig(pools, key);
      const pool: YamlMap = configured ?? new Map();
      return (
        models.hasEffort(model, floor, models.instanceBlocked(pool, emerg, mid, model, resolve)) &&
        available(pool, mid, model, now, av)
      );
    });
  };
  for (const provider of c6.freshCache.providers) {
    if (!provider.can_run_child || !provider.models.length) continue;
    try {
      if (check(provider.id, provider.models)) omitted.push(provider.id);
    } catch {
      uncertain.push(provider.id);
    }
  }
  if (!omitted.length) return uncertain.length ? uncertainC6(uncertain.join(", ")) : undefined;
  const h = c6.harness ?? c6.freshCache.harness;
  return [
    `error: partial --available forces same-family review while fresh ${h} discovery has runnable cross-family pool(s): ${omitted.join(", ")}`,
    `action: rerun select without --available to use full ${h} discovery (or include ${omitted.join(", ")} in --available, or pass --exclude-provider <id> to narrow)`,
  ];
}
