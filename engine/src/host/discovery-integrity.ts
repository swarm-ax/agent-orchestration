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

function assetPools(assets: YamlMap | undefined): AssetPools {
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
    const pr: unknown = e.get("probe");
    const k: unknown = pr instanceof Map ? pr.get("kind") : undefined;
    pools.push({
      id: tid,
      kind: typeof k === "string" && k.trim() !== "" ? casefold(k.trim()) : undefined,
    });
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
  harness: string | undefined,
): DiscoveryIntegrityIssue | undefined {
  if (ap.pools.length === 0 || present.size === 0) return undefined;
  const hSet = harness !== undefined ? ap.byHarness.get(casefold(harness)) : undefined;
  const kinds = new Set<string>();
  let inH = false;
  for (const p of ap.pools) {
    const k = casefold(p.id);
    if (!present.has(k)) continue;
    if (p.kind !== undefined) kinds.add(p.kind);
    if (hSet?.has(k) === true) inH = true;
  }
  const omitted = ap.pools
    .filter(
      (p) =>
        !present.has(casefold(p.id)) &&
        ((p.kind !== undefined && kinds.has(p.kind)) ||
          (inH && hSet?.has(casefold(p.id)) === true)),
    )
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
  canon: (id: string) => string,
  replace: boolean,
): DiscoveryIntegrityIssue | undefined {
  if (!cand.verified && existing.verified)
    return mk(
      "verified_regression",
      `unverified ${cand.source} discovery cannot overwrite fresh verified ${existing.source} cache`,
      `capture verified discovery via CLI, hook, or dumped file instead of ${cand.source}`,
    );
  if (replace || cand.source === "cli" || cand.source === "hook") return undefined;
  if (existing.verified && Date.parse(cand.captured_at) < Date.parse(existing.captured_at))
    return mk(
      "verified_regression",
      "candidate discovery is older than the existing fresh verified cache",
      "pass a fresher discovery file or pass --replace to overwrite the cache",
    );
  const all = new Set(cand.providers.map((p) => canon(p.id)));
  const dropped = existing.providers
    .filter((p) => p.can_run_child && !all.has(canon(p.id)))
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
  canon: (id: string) => string,
  harness: string,
): DiscoveryIntegrityIssue | undefined {
  const omitted =
    fresh?.providers
      .filter((p) => p.can_run_child && !excluded.has(canon(p.id)) && !offered.has(canon(p.id)))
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

/** Design §2.2 integrity checks: subset, sibling accounts, and no regression against fresher verified cache. */
export function checkDiscoveryIntegrity(opts: {
  harness?: string | undefined;
  assets?: YamlMap | undefined;
  existingCache?: DiscoveryCache | undefined;
  now?: Date | undefined;
  offeredPairs?: readonly string[] | undefined;
  candidate?: DiscoveryCache | undefined;
  forCacheWrite?: boolean | undefined;
  replace?: boolean | undefined;
  canonicalProvider?: ((id: string) => string) | undefined;
}): DiscoveryIntegrityResult {
  const issues: DiscoveryIntegrityIssue[] = [];
  const push = (i: DiscoveryIntegrityIssue | undefined): void => {
    if (i !== undefined) issues.push(i);
  };
  const canon = (id: string): string =>
    casefold(opts.canonicalProvider !== undefined ? opts.canonicalProvider(id) : id);
  const fresh =
    opts.existingCache !== undefined &&
    isDiscoveryCacheFresh(opts.existingCache, { now: opts.now, assets: opts.assets })
      ? opts.existingCache
      : undefined;
  const harness = opts.harness ?? opts.candidate?.harness ?? fresh?.harness ?? "harness";
  if (opts.forCacheWrite === true && opts.candidate === undefined)
    issues.push(
      mk(
        "unstructured_cache_write",
        "plain pair lists without providers[] cannot update the shared discovery cache",
        "pass structured discovery JSON (with providers[]) to update the cache",
      ),
    );
  const ap = assetPools(opts.assets);
  if (opts.candidate !== undefined) {
    push(
      checkSiblings(
        new Set(opts.candidate.providers.map((p) => canon(p.id))),
        ap,
        opts.harness ?? opts.candidate.harness,
      ),
    );
    if (fresh !== undefined)
      push(checkRegression(opts.candidate, fresh, canon, opts.replace === true));
  } else if (opts.offeredPairs !== undefined) {
    const offered = new Set(
      opts.offeredPairs
        .filter((p) => p.indexOf(":") > 0)
        .map((p) => canon(p.slice(0, p.indexOf(":")).trim())),
    );
    push(checkSubset(offered, fresh, ap.excluded, canon, harness));
    push(checkSiblings(offered, ap, opts.harness));
  }
  return issues.length === 0 ? { ok: true } : { ok: false, issues };
}
