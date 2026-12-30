// Fast-tier default detection and restore-action formatting for live probe (parity with orch_usage_tiers.py).
import { basename, join } from "node:path";

import { preference } from "../../core/assets.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { deferNow } from "../shared/result.ts";
import { resolvePoolId } from "./admit.ts";
import { inspectFastTierDefault } from "./probe-accounts.ts";
import { APPROVAL_RESET, parseOffsetStamp, POOL_ID, validCondition } from "./probe-approvals.ts";
import {
  callerPath,
  expandUser,
  has,
  inferProbe,
  isMap,
  shellQuote,
  strOf,
  type Env,
} from "./probe-live-args.ts";
import { casefold, isPyPrintable, pyAsciiInner, pyShown } from "./probe-toml.ts";
import type { AssetsFileOps } from "./transaction.ts";

const PLAN_LINE_MAX = 350;
const CAP = 10;
const DEFAULT_STANDARD_TIERS = new Set(["default", "standard", "auto"]);
const SERVICE_TIERS = ["default", "fast", "ultrafast"] as const;
const TIER_MAP = new Map<string, "fast" | "ultrafast">([
  ["priority", "fast"],
  ["fast", "fast"],
  ["ultrafast", "ultrafast"],
]);

export type FastTierDefault = {
  readonly provider: string;
  readonly path: string;
  readonly field: string;
  readonly standard: "default" | "false";
  readonly tier: string;
};
export type FastTierReport = {
  readonly notes: readonly string[];
  readonly actions: readonly string[];
};

type Backend = "codex" | "claude";
const BACKENDS: readonly (readonly [Backend, string, string, string])[] = [
  ["codex", "config.toml", "codex_home", "CODEX_HOME"],
  ["claude", "settings.json", "config_dir", "CLAUDE_CONFIG_DIR"],
];
const FAMILY_RULES: readonly (readonly [string, readonly string[], string])[] = [
  ["claude", ["claude", "anthropic"], "anthropic"],
  ["codex", ["codex", "openai"], "openai"],
  ["antigravity", ["gemini", "google"], "google"],
];

function inferredFamily(pool: YamlMap | undefined, idFallback?: string): string | undefined {
  const explicit = pool?.get("family");
  if (typeof explicit === "string" && explicit !== "") return explicit.trim().toLowerCase();
  const probe = pool?.get("probe");
  const rawKind = isMap(probe) ? probe.get("kind") : undefined;
  const k = typeof rawKind === "string" ? rawKind.toLowerCase() : "";
  const pid = (pool !== undefined ? (strOf(pool, "id") ?? "") : (idFallback ?? "")).toLowerCase();
  return FAMILY_RULES.find(
    ([kindName, hints]) => k === kindName || hints.some((h) => pid.includes(h)),
  )?.[2];
}

function standardTiersForPool(
  catalog: YamlMap | undefined,
  assets: YamlMap,
  pool: YamlMap,
  provider: string,
  backend: Backend,
): ReadonlySet<string> {
  const quirks = catalog?.get("quirks");
  if (!isMap(quirks)) return DEFAULT_STANDARD_TIERS;
  for (const key of [
    provider,
    resolvePoolId(assets, provider),
    backend,
    inferredFamily(undefined, backend),
    inferredFamily(pool),
  ]) {
    if (key === undefined) continue;
    const entry = quirks.get(key);
    if (!isMap(entry) || !entry.has("standard_service_tiers")) continue;
    const raw = entry.get("standard_service_tiers");
    return Array.isArray(raw)
      ? new Set(raw.filter((x): x is string => typeof x === "string").map(casefold))
      : DEFAULT_STANDARD_TIERS;
  }
  return DEFAULT_STANDARD_TIERS;
}

function nativeTierPools(assets: YamlMap, backend: Backend): YamlMap[] {
  const raw = assets.get("providers");
  const pools = Array.isArray(raw)
    ? raw.filter(
        (p): p is YamlMap => isMap(p) && inferProbe(p)?.["kind"] === backend && has(strOf(p, "id")),
      )
    : [];
  return pools.length > 0
    ? pools
    : [
        new Map<string, YamlValue>([
          ["id", backend],
          ["probe", new Map<string, YamlValue>([["kind", backend]])],
        ]),
      ];
}

function accountHome(
  pool: YamlMap,
  homeKey: string,
  envKey: string,
  backend: Backend,
  env: Env,
): string {
  const probe = pool.get("probe");
  if (isMap(probe) && probe.has(homeKey)) {
    const raw = probe.get(homeKey);
    if (typeof raw !== "string") deferNow("probe home");
    if (has(raw)) return raw;
  }
  const envDir = env[envKey];
  return has(envDir) ? envDir : backend === "codex" ? "~/.codex" : "~/.claude";
}

export function detectFastTierDefaults(
  assets: YamlMap,
  env: Env,
  home: string,
  cwd: string,
  assetsPath: string,
  ops: AssetsFileOps,
  catalog?: YamlMap,
): FastTierDefault[] {
  const found: FastTierDefault[] = [];
  for (const [backend, filename, homeKey, envKey] of BACKENDS) {
    for (const pool of nativeTierPools(assets, backend)) {
      const provider = strOf(pool, "id");
      if (!has(provider)) continue;
      const file = join(
        callerPath(cwd, expandUser(accountHome(pool, homeKey, envKey, backend, env), home)),
        filename,
      );
      try {
        if (ops.lstat(file) === undefined) continue;
      } catch {
        deferNow("fast-tier");
      }
      const res = inspectFastTierDefault(file, backend, assetsPath, {
        standardTiers: standardTiersForPool(catalog, assets, pool, provider, backend),
        skipLocalQuirksCheck: catalog !== undefined,
      });
      if (res.kind === "defer") deferNow("fast-tier");
      if (res.kind === "fast")
        found.push({
          provider,
          path: file,
          field: res.field,
          standard: res.standard,
          tier: res.tier,
        });
    }
  }
  return found;
}

export const preserveFastPools = (
  assets: YamlMap,
  defaults: readonly FastTierDefault[],
): ReadonlySet<string> => new Set(defaults.map((d) => resolvePoolId(assets, d.provider)));

type ValidGrant = {
  readonly target: string;
  readonly tier: "fast" | "ultrafast";
  readonly until:
    | { readonly kind: "none" }
    | { readonly kind: "time"; readonly ms: number; readonly iso: string }
    | { readonly kind: "reset" }
    | { readonly kind: "next-reset" };
  readonly hasContext: boolean;
  readonly hasHeadroom: boolean;
};

function parseUntil(entry: YamlMap): ValidGrant["until"] | undefined {
  if (!entry.has("until")) return { kind: "none" };
  const raw = entry.get("until");
  if (raw === "next-reset") {
    if (entry.has("bound")) deferNow("fast-tier");
    if (entry.has("backstop") && parseOffsetStamp(entry.get("backstop")) === undefined)
      return undefined;
    return { kind: "next-reset" };
  }
  if (typeof raw === "string" && APPROVAL_RESET.test(raw)) return { kind: "reset" };
  const stamp = parseOffsetStamp(raw);
  return stamp === undefined ? undefined : { kind: "time", ms: stamp.ms, iso: stamp.iso };
}

function parseFastApprovalEntry(entry: YamlValue): ValidGrant | undefined {
  if (typeof entry === "string")
    return POOL_ID.test(entry)
      ? {
          target: entry,
          tier: "fast",
          until: { kind: "none" },
          hasContext: false,
          hasHeadroom: false,
        }
      : undefined;
  if (!isMap(entry)) return undefined;
  const target = entry.get("target");
  if (typeof target !== "string" || !POOL_ID.test(target)) return undefined;
  const allowed = new Set(["target", "until", "when", "tier"]);
  if (entry.get("until") === "next-reset") {
    allowed.add("bound");
    allowed.add("backstop");
  }
  if ([...entry.keys()].some((k) => !allowed.has(k))) return undefined;
  const tierRaw = entry.has("tier") ? entry.get("tier") : "fast";
  if (tierRaw !== "fast" && tierRaw !== "ultrafast") return undefined;
  let hasContext = false;
  let hasHeadroom = false;
  if (entry.has("when")) {
    const when = entry.get("when");
    if (!isMap(when)) return undefined;
    for (const k of when.keys()) {
      const v = when.get(k);
      if (v === undefined || !validCondition(k, v)) return undefined;
    }
    hasHeadroom = when.has("min_headroom");
    hasContext = when.size > (hasHeadroom ? 1 : 0);
  }
  const until = parseUntil(entry);
  return until === undefined
    ? undefined
    : { target, tier: tierRaw, until, hasContext, hasHeadroom };
}

function validGrantsForPool(assets: YamlMap, canonical: string): ValidGrant[] {
  const rawList = preference(assets, "approved_fast");
  if (!Array.isArray(rawList)) return [];
  const grants: ValidGrant[] = [];
  for (const entry of rawList) {
    const parsed = parseFastApprovalEntry(entry);
    if (parsed !== undefined && resolvePoolId(assets, parsed.target) === canonical)
      grants.push(parsed);
  }
  return grants;
}

function isTierApproved(
  assets: YamlMap,
  canonical: string,
  grants: readonly ValidGrant[],
  tier: string,
  nowMs: number | undefined,
): boolean {
  const mapped = TIER_MAP.get(casefold(tier.trim()));
  if (mapped === undefined) return false;
  let best = 0;
  const providers = assets.get("providers");
  if (Array.isArray(providers)) {
    for (const p of providers) {
      const id = isMap(p) ? strOf(p, "id") : undefined;
      if (
        isMap(p) &&
        has(id) &&
        resolvePoolId(assets, id) === canonical &&
        p.get("service_tier") === "fast"
      )
        best = Math.max(best, SERVICE_TIERS.indexOf("fast"));
    }
  }
  for (const g of grants) {
    if (g.until.kind === "reset" || g.until.kind === "next-reset" || g.hasContext) continue;
    if (g.until.kind === "time" && (nowMs === undefined || nowMs >= g.until.ms)) continue;
    if (g.hasHeadroom) deferNow("fast-tier");
    best = Math.max(best, SERVICE_TIERS.indexOf(g.tier));
  }
  return SERVICE_TIERS.indexOf(mapped) <= best;
}

export function fastDefaultReport(
  defaults: readonly FastTierDefault[],
  assets: YamlMap,
  nowMs: number,
): FastTierReport {
  const actions: string[] = [];
  const notes: string[] = [];
  for (const d of defaults) {
    const canonical = resolvePoolId(assets, d.provider);
    const grants = validGrantsForPool(assets, canonical);
    const label = pyShown(d.provider, 70);
    const rawLoc = shellQuote(isPyPrintable(d.path) ? d.path : pyAsciiInner(d.path));
    const location = rawLoc.length > 140 ? `<${basename(d.path)} for ${label}>` : rawLoc;
    let expiry: { ms: number; iso: string } | undefined;
    for (const g of grants) {
      if (g.until.kind === "time" && (expiry === undefined || g.until.ms > expiry.ms))
        expiry = { ms: g.until.ms, iso: g.until.iso };
    }
    if (isTierApproved(assets, canonical, grants, d.tier, nowMs)) {
      const grantText =
        expiry !== undefined && !isTierApproved(assets, canonical, grants, d.tier, undefined)
          ? `; approval ${label} expires ${expiry.iso}`
          : "";
      const value = isPyPrintable(d.tier) ? pyShown(d.tier.trim(), 48) : "<fast tier>";
      notes.push(
        `note: ${location} sets ${value} globally${grantText}; apply fast per dispatch instead`,
      );
      continue;
    }
    const reason =
      expiry !== undefined
        ? `approval for ${label} expired at ${expiry.iso}`
        : `unapproved fast tier for ${label}`;
    actions.push(`restore ${location} ${d.field} to ${d.standard} (${reason})`);
  }
  return { notes: [...new Set(notes)], actions: [...new Set(actions)] };
}

const capLines = (items: readonly string[], full: boolean): string[] =>
  full || items.length <= CAP
    ? [...items]
    : [...items.slice(0, CAP), `… ${items.length - CAP} more (rerun with --full)`];

export function formatTierOutput(report: FastTierReport, decision: string, full = false): string[] {
  const notes = capLines(report.notes, full);
  const { actions } = report;
  if (actions.length === 0) return [...notes, `action: ${decision}`];
  if (actions.length === 1 && actions[0] !== undefined) {
    return `action: ${actions[0]}; then ${decision}`.length > PLAN_LINE_MAX
      ? [...notes, `next: ${decision}`, `action: ${actions[0]}`]
      : [...notes, `action: ${actions[0]}; then ${decision}`];
  }
  return [
    ...notes,
    ...capLines(
      actions.map((a) => `note: ${a}`),
      full,
    ),
    `next: ${decision}`,
    "action: apply the service-tier changes listed above; then follow the next step",
  ];
}
