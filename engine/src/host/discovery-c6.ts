import type { YamlMap } from "../core/yaml.ts";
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

function usable(
  mid: string,
  pool: YamlMap,
  now: models.Now,
  av: models.Avoid,
  res: models.Resolve,
) {
  const [m, amb] = res(mid, true, true);
  if (amb || m === undefined || m.get("coordinator") === true) return undefined;
  if (m.get("rating") === "unrated" || m.get("cost") === "emergency") return undefined;
  const fam = models.family(m);
  if (fam === undefined || models.modelPolicy(pool, mid, m, undefined, av) === "avoid")
    return undefined;
  const g = models.modelGroup(pool, mid, m);
  if (g !== undefined) {
    const lk = models.modelLock(g, mid, m, now);
    const locked = lk?.until !== undefined && !lk.expired;
    if (models.scopeState(g, now).status === "exhausted" || locked) return undefined;
    if (models.modelPolicy(pool, mid, m, g, av) === "avoid") return undefined;
  }
  return { m, fam };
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
  const excl = new Set(c6.excludeProviders.map((id) => casefold(canon(id))));
  const offered = new Set(
    offeredPairs.flatMap((p) => {
      const sp = pairOf(p);
      return sp !== undefined ? [`${casefold(canon(sp[0]))}:${sp[1].trim().toLowerCase()}`] : [];
    }),
  );
  const omitted = c6.freshCache.providers
    .filter((p) => {
      try {
        const k = casefold(canon(p.id));
        const inH = hSet === undefined || hSet.has(k);
        if (!p.can_run_child || p.models.length === 0 || excl.has(k) || !inH) return false;
        const ps = models.providerState(assets, k, now);
        if (
          ps.pool.get("policy") === "avoid" ||
          ps.pool.get("pay_per_use") === true ||
          ps.status === "exhausted"
        )
          return false;
        return p.models.some((m) => {
          if (offered.has(`${k}:${m.trim().toLowerCase()}`)) return false;
          const u = usable(m, ps.pool, now, av, resolve);
          return (
            u !== undefined &&
            u.fam !== authorFam &&
            models.hasEffort(u.m, floor, models.instanceBlocked(ps.pool, emerg, m, u.m, resolve))
          );
        });
      } catch {
        return false;
      }
    })
    .map((p) => p.id);
  if (omitted.length === 0) return undefined;
  const h = c6.harness ?? c6.freshCache.harness;
  return [
    `error: partial --available forces same-family review while fresh ${h} discovery has runnable cross-family pool(s): ${omitted.join(", ")}`,
    `action: rerun select without --available to use full ${h} discovery (or include ${omitted.join(", ")} in --available, or pass --exclude-provider <id> to narrow)`,
  ];
}
