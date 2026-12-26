import { probeOf } from "../commands/board/tick-pools.ts";
import { preference } from "../core/assets.ts";
import type { YamlMap } from "../core/yaml.ts";
import { casefold } from "../plan-catalog/states.ts";
import { isDiscoveryCacheFresh, type DiscoveryCache } from "./discovery.ts";

export type DiscoveryIntegrityIssue = {
  code:
    | "subset_omission"
    | "sibling_omission"
    | "verified_regression"
    | "pool_regression"
    | "unstructured_cache_write";
  message: string;
  action: string;
  omitted: string[];
};
export type DiscoveryIntegrityResult =
  | { ok: true }
  | { ok: false; issues: DiscoveryIntegrityIssue[] };

type AssetPools = {
  pools: { id: string; kind: string | undefined }[];
  excluded: Set<string>;
  byHarness: Map<string, Set<string>>;
};

const mk = (
  code: DiscoveryIntegrityIssue["code"],
  message: string,
  action: string,
  omitted: string[] = [],
): DiscoveryIntegrityIssue => ({ code, message, action, omitted });

function inferredKind(entry: YamlMap, id: string): string | undefined {
  try {
    const k: unknown = probeOf(entry, id)?.get("kind");
    return typeof k === "string" && k.trim() !== "" ? casefold(k.trim()) : undefined;
  } catch {
    return undefined;
  }
}

export function assetPools(assets: YamlMap | undefined): AssetPools {
  const pools: { id: string; kind: string | undefined }[] = [];
  const excluded = new Set<string>();
  const byHarness = new Map<string, Set<string>>();
  if (assets === undefined) return { pools, excluded, byHarness };
  const allowPpu = preference(assets, "pay_per_use") === "ask";
  const raw = assets.get("providers");
  for (const e of Array.isArray(raw) ? (raw as unknown[]) : []) {
    if (!(e instanceof Map)) continue;
    const id: unknown = e.get("id");
    if (typeof id !== "string" || id.trim() === "") continue;
    const tid = id.trim();
    if (e.get("policy") === "avoid" || (e.get("pay_per_use") === true && !allowPpu)) {
      excluded.add(casefold(tid));
      continue;
    }
    pools.push({ id: tid, kind: inferredKind(e, tid) });
  }
  const harnesses = assets.get("harnesses");
  if (harnesses instanceof Map) {
    for (const [h, sc] of harnesses) {
      const hp = sc instanceof Map ? sc.get("providers") : undefined;
      if (hp instanceof Map) byHarness.set(casefold(h), new Set([...hp.keys()].map(casefold)));
    }
  }
  return { pools, excluded, byHarness };
}

function checkSiblings(
  present: ReadonlySet<string>,
  ap: AssetPools,
  hSet: ReadonlySet<string> | undefined,
  skip: ReadonlySet<string>,
): DiscoveryIntegrityIssue | undefined {
  if (ap.pools.length === 0 || present.size === 0) return undefined;
  const scoped = hSet === undefined ? ap.pools : ap.pools.filter((p) => hSet.has(casefold(p.id)));
  const kinds = new Set<string>();
  for (const p of scoped) {
    const k = casefold(p.id);
    if (present.has(k) && p.kind !== undefined) kinds.add(p.kind);
  }
  const omitted = scoped
    .filter((p) => {
      const k = casefold(p.id);
      return !present.has(k) && !skip.has(k) && p.kind !== undefined && kinds.has(p.kind);
    })
    .map((p) => p.id);
  return omitted.length === 0
    ? undefined
    : mk(
        "sibling_omission",
        `active sibling account(s) omitted from discovery: ${omitted.join(", ")}`,
        `include sibling account(s) (${omitted.join(", ")}), refresh discovery, or pass --exclude-provider <id>`,
        omitted,
      );
}

function checkRegression(
  cand: DiscoveryCache,
  existing: DiscoveryCache,
  excluded: ReadonlySet<string>,
  hSet: ReadonlySet<string> | undefined,
  canon: (id: string) => string,
  replace: boolean,
): DiscoveryIntegrityIssue | undefined {
  if (!cand.verified && existing.verified)
    return mk(
      "verified_regression",
      `unverified ${cand.source} discovery cannot overwrite fresh verified ${existing.source} cache`,
      `capture verified discovery via CLI, hook, or dumped file instead of ${cand.source}`,
    );
  if (replace || cand.source === "cli" || cand.source === "hook" || cand.source === "harness")
    return undefined;
  if (existing.verified && Date.parse(cand.captured_at) < Date.parse(existing.captured_at))
    return mk(
      "verified_regression",
      "candidate discovery is older than the existing fresh verified cache",
      "pass a fresher discovery file or pass --replace to overwrite the cache",
    );
  const all = new Set(cand.providers.map((p) => canon(p.id)));
  const dropped = existing.providers
    .filter((p) => {
      const k = canon(p.id);
      return (
        p.can_run_child &&
        p.models.length > 0 &&
        !excluded.has(k) &&
        (hSet === undefined || hSet.has(k)) &&
        !all.has(k)
      );
    })
    .map((p) => p.id);
  return dropped.length === 0
    ? undefined
    : mk(
        "pool_regression",
        `candidate discovery drops active pool(s) without marking canRunChildTask=false: ${dropped.join(", ")}`,
        `capture full discovery including ${dropped.join(", ")} or pass --replace to overwrite`,
        dropped,
      );
}

function checkSubset(
  offered: ReadonlySet<string>,
  fresh: DiscoveryCache | undefined,
  excluded: ReadonlySet<string>,
  hSet: ReadonlySet<string> | undefined,
  canon: (id: string) => string,
  harness: string,
): DiscoveryIntegrityIssue | undefined {
  const omitted =
    fresh?.providers
      .filter((p) => {
        const k = canon(p.id);
        return (
          p.can_run_child &&
          p.models.length > 0 &&
          !excluded.has(k) &&
          (hSet === undefined || hSet.has(k)) &&
          !offered.has(k)
        );
      })
      .map((p) => p.id) ?? [];
  return omitted.length === 0
    ? undefined
    : mk(
        "subset_omission",
        `omitted active ${harness} discovery pool(s): ${omitted.join(", ")}`,
        `rerun without --available to use full ${harness} discovery (omitted: ${omitted.join(", ")}), or pass --exclude-provider <id> to narrow`,
        omitted,
      );
}

const verifiedOf = (fresh: DiscoveryCache | undefined, advisory: boolean) =>
  advisory ? (fresh?.verified === true ? fresh : undefined) : fresh;

const offeredSet = (pairs: readonly string[], canon: (id: string) => string) =>
  new Set(
    pairs.filter((p) => p.indexOf(":") > 0).map((p) => canon(p.slice(0, p.indexOf(":")).trim())),
  );

function freshCache(
  cache: DiscoveryCache | undefined,
  now: Date | undefined,
  assets: YamlMap | undefined,
): DiscoveryCache | undefined {
  return cache !== undefined && isDiscoveryCacheFresh(cache, { now, assets }) ? cache : undefined;
}

/** Design §2.2 integrity checks: subset, sibling accounts, and no regression against fresher verified cache. */
export function checkDiscoveryIntegrity(opts: {
  harness?: string | undefined;
  assets?: YamlMap | undefined;
  existingCache?: DiscoveryCache | undefined;
  now?: Date | undefined;
  offeredPairs?: readonly string[] | undefined;
  candidate?: DiscoveryCache | undefined;
  localCodex?: boolean;
  forCacheWrite?: boolean | undefined;
  replace?: boolean | undefined;
  excludeProviders?: readonly string[] | undefined;
  canonicalProvider?: ((id: string) => string) | undefined;
  explicitAdvisory?: boolean | undefined;
}): DiscoveryIntegrityResult {
  const issues: DiscoveryIntegrityIssue[] = [];
  const push = (i: DiscoveryIntegrityIssue | undefined): void => {
    if (i !== undefined) issues.push(i);
  };
  const canon = (id: string): string =>
    casefold(opts.canonicalProvider !== undefined ? opts.canonicalProvider(id) : id);
  const fresh = freshCache(opts.existingCache, opts.now, opts.assets);
  const harness = opts.harness ?? opts.candidate?.harness ?? fresh?.harness;
  if (opts.forCacheWrite === true && opts.candidate === undefined)
    issues.push(
      mk(
        "unstructured_cache_write",
        "plain pair lists without providers[] cannot update the shared discovery cache",
        "pass structured discovery JSON (with providers[]) to update the cache",
      ),
    );
  const ap = assetPools(opts.assets);
  const excluded = new Set([...ap.excluded, ...(opts.excludeProviders ?? []).map(canon)]);
  const hSet = harness !== undefined ? ap.byHarness.get(casefold(harness)) : undefined;
  if (opts.candidate !== undefined) {
    if (opts.localCodex !== true)
      push(
        checkSiblings(
          new Set(opts.candidate.providers.map((p) => canon(p.id))),
          ap,
          hSet,
          excluded,
        ),
      );
    if (fresh !== undefined)
      push(checkRegression(opts.candidate, fresh, excluded, hSet, canon, opts.replace === true));
  } else if (opts.offeredPairs !== undefined) {
    const offered = offeredSet(opts.offeredPairs, canon);
    const unrunnable = new Set(
      (fresh?.providers ?? [])
        .filter((p) => !p.can_run_child || p.models.length === 0)
        .map((p) => canon(p.id)),
    );
    const adv = opts.explicitAdvisory === true;
    const vFresh = verifiedOf(fresh, adv);
    push(checkSubset(offered, vFresh, excluded, hSet, canon, harness ?? "harness"));
    if (!adv || vFresh === undefined)
      push(checkSiblings(offered, ap, hSet, new Set([...excluded, ...unrunnable])));
  }
  return issues.length === 0 ? { ok: true } : { ok: false, issues };
}
