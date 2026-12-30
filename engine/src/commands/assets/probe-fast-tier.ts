// Fast-tier default detection and restore-action formatting for live probe (parity with orch_usage_tiers.py).
import { basename, join } from "node:path";

import { preference } from "../../core/assets.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant } from "../../supervision/text.ts";
import { deferNow } from "../shared/result.ts";
import { resolvePoolId } from "./admit.ts";
import { inspectFastTierDefault, isPyPrintable, pyAsciiInner, pyShown } from "./probe-accounts.ts";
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
import type { AssetsFileOps } from "./transaction.ts";

export { resolvePoolId } from "./admit.ts";

const PLAN_LINE_MAX = 350;
const CAP = 10;
const DEFAULT_STANDARD_TIERS = new Set(["default", "standard", "auto"]);
const SERVICE_TIERS = ["default", "fast", "ultrafast"] as const;
const TIER_MAP = new Map<string, "fast" | "ultrafast">([
  ["priority", "fast"],
  ["fast", "fast"],
  ["ultrafast", "ultrafast"],
]);
const POOL_ID = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
const APPROVAL_RESET = pythonRegex(String.raw`^reset(?::[A-Za-z0-9][A-Za-z0-9_-]*)?\Z`);
const DATE = String.raw`[0-9]{4}-[0-9]{2}-[0-9]{2}`;
const CLOCK = String.raw`[T ](?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9])?`;
const OFFSET = pythonRegex(String.raw`^${DATE}${CLOCK}(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z`);
const WHEN_CHOICES = new Map<string, readonly string[]>([
  ["complexity", ["trivial", "standard", "hard", "frontier"]],
  ["risk", ["low", "medium", "high"]],
  ["role", ["implementer", "reviewer", "orchestrator"]],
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
  const rawKind = isMap(probe) && typeof probe.get("kind") === "string" ? probe.get("kind") : "";
  const k = (rawKind as string).toLowerCase();
  const pid = (pool !== undefined ? (strOf(pool, "id") ?? "") : (idFallback ?? "")).toLowerCase();
  for (const [kindName, hints, family] of FAMILY_RULES) {
    if (k === kindName || hints.some((h) => pid.includes(h))) return family;
  }
  return undefined;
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
  const canonical = resolvePoolId(assets, provider);
  const driverFamily = inferredFamily(undefined, backend);
  const poolFamily = inferredFamily(pool);
  const keys = [provider, canonical, backend, driverFamily, poolFamily];
  for (const key of keys) {
    if (key === undefined) continue;
    const entry = quirks.get(key);
    if (!isMap(entry) || !entry.has("standard_service_tiers")) continue;
    const raw = entry.get("standard_service_tiers");
    if (!Array.isArray(raw)) return DEFAULT_STANDARD_TIERS;
    return new Set(
      raw.filter((x): x is string => typeof x === "string").map((s) => s.toLowerCase()),
    );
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
  if (pools.length > 0) return pools;
  const fallback: YamlMap = new Map<string, YamlValue>([
    ["id", backend],
    ["probe", new Map<string, YamlValue>([["kind", backend]])],
  ]);
  return [fallback];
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
  if (has(envDir)) return envDir;
  return backend === "codex" ? "~/.codex" : "~/.claude";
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
      const rawHome = accountHome(pool, homeKey, envKey, backend, env);
      const file = join(callerPath(cwd, expandUser(rawHome, home)), filename);
      try {
        if (ops.lstat(file) === undefined) continue;
      } catch {
        deferNow("fast-tier");
      }
      const standardTiers = standardTiersForPool(catalog, assets, pool, provider, backend);
      const result = inspectFastTierDefault(file, backend, assetsPath, {
        standardTiers,
        skipLocalQuirksCheck: catalog !== undefined,
      });
      if (result.kind === "defer") deferNow("fast-tier");
      if (result.kind === "fast") {
        found.push({
          provider,
          path: file,
          field: result.field,
          standard: result.standard,
          tier: result.tier,
        });
      }
    }
  }
  return found;
}

export function preserveFastPools(
  assets: YamlMap,
  defaults: readonly FastTierDefault[],
): ReadonlySet<string> {
  return new Set(defaults.map((d) => resolvePoolId(assets, d.provider)));
}

type ValidGrant = {
  readonly target: string;
  readonly tier: "fast" | "ultrafast";
  readonly until:
    | { readonly kind: "none" }
    | { readonly kind: "time"; readonly ms: number; readonly iso: string }
    | { readonly kind: "reset" }
    | { readonly kind: "next-reset" };
  readonly hasContextCondition: boolean;
  readonly hasMinHeadroom: boolean;
};

function isValidWhen(when: YamlValue | undefined): {
  ok: boolean;
  hasContext: boolean;
  hasHeadroom: boolean;
} {
  if (!isMap(when)) return { ok: false, hasContext: false, hasHeadroom: false };
  let hasContext = false;
  let hasHeadroom = false;
  for (const [k, v] of Array.from(when)) {
    if (k === "min_headroom") {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100)
        return { ok: false, hasContext: false, hasHeadroom: false };
      hasHeadroom = true;
      continue;
    }
    const choices = WHEN_CHOICES.get(k);
    if (
      choices === undefined ||
      !Array.isArray(v) ||
      v.length === 0 ||
      !v.every((item) => typeof item === "string" && choices.includes(item))
    )
      return { ok: false, hasContext: false, hasHeadroom: false };
    hasContext = true;
  }
  return { ok: true, hasContext, hasHeadroom };
}

function parseTimestamp(value: YamlValue | undefined): { ms: number; iso: string } | undefined {
  if (typeof value !== "string" || !OFFSET.test(value)) return undefined;
  const stamp = parseInstant(value);
  if (stamp === undefined || value.startsWith("0000") || !Number.isSafeInteger(stamp.micros))
    return undefined;
  return { ms: stamp.micros / 1000, iso: stamp.iso };
}

function parseUntil(entry: YamlMap): ValidGrant["until"] | undefined {
  if (!entry.has("until")) return { kind: "none" };
  const raw = entry.get("until");
  if (raw === "next-reset") {
    if (entry.has("bound")) deferNow("fast-tier");
    if (entry.has("backstop") && parseTimestamp(entry.get("backstop")) === undefined)
      return undefined;
    return { kind: "next-reset" };
  }
  if (typeof raw === "string" && APPROVAL_RESET.test(raw)) return { kind: "reset" };
  const stamp = parseTimestamp(raw);
  return stamp === undefined ? undefined : { kind: "time", ms: stamp.ms, iso: stamp.iso };
}

function parseFastApprovalEntry(entry: YamlValue): ValidGrant | undefined {
  if (typeof entry === "string") {
    return POOL_ID.test(entry)
      ? {
          target: entry,
          tier: "fast",
          until: { kind: "none" },
          hasContextCondition: false,
          hasMinHeadroom: false,
        }
      : undefined;
  }
  if (!isMap(entry)) return undefined;
  const target = entry.get("target");
  if (typeof target !== "string" || !POOL_ID.test(target)) return undefined;
  const allowed = new Set(["target", "until", "when", "tier"]);
  if (entry.get("until") === "next-reset") {
    allowed.add("bound");
    allowed.add("backstop");
  }
  for (const key of entry.keys()) {
    if (!allowed.has(key)) return undefined;
  }
  const tierRaw = entry.has("tier") ? entry.get("tier") : "fast";
  if (tierRaw !== "fast" && tierRaw !== "ultrafast") return undefined;
  let hasContextCondition = false;
  let hasMinHeadroom = false;
  if (entry.has("when")) {
    const check = isValidWhen(entry.get("when"));
    if (!check.ok) return undefined;
    hasContextCondition = check.hasContext;
    hasMinHeadroom = check.hasHeadroom;
  }
  const until = parseUntil(entry);
  if (until === undefined) return undefined;
  return { target, tier: tierRaw, until, hasContextCondition, hasMinHeadroom };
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
  const mapped = TIER_MAP.get(tier.trim().toLowerCase());
  if (mapped === undefined) return false;
  let bestIndex = 0;
  const providers = assets.get("providers");
  if (Array.isArray(providers)) {
    for (const p of providers) {
      if (!isMap(p)) continue;
      const id = strOf(p, "id");
      if (has(id) && resolvePoolId(assets, id) === canonical && p.get("service_tier") === "fast")
        bestIndex = Math.max(bestIndex, SERVICE_TIERS.indexOf("fast"));
    }
  }
  for (const g of grants) {
    if (g.until.kind === "reset" || g.until.kind === "next-reset") continue;
    if (g.until.kind === "time" && (nowMs === undefined || nowMs >= g.until.ms)) continue;
    if (g.hasContextCondition) continue;
    if (g.hasMinHeadroom) deferNow("fast-tier");
    bestIndex = Math.max(bestIndex, SERVICE_TIERS.indexOf(g.tier));
  }
  return SERVICE_TIERS.indexOf(mapped) <= bestIndex;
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
      const permanent = isTierApproved(assets, canonical, grants, d.tier, undefined);
      const grantText =
        expiry !== undefined && !permanent ? `; approval ${label} expires ${expiry.iso}` : "";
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

function capLines(items: readonly string[], full: boolean): string[] {
  if (full || items.length <= CAP) return [...items];
  return [...items.slice(0, CAP), `… ${items.length - CAP} more (rerun with --full)`];
}

export function formatTierOutput(report: FastTierReport, decision: string, full = false): string[] {
  const notes = capLines(report.notes, full);
  const { actions } = report;
  if (actions.length === 0) return [...notes, `action: ${decision}`];
  if (actions.length === 1 && actions[0] !== undefined) {
    const only = actions[0];
    if (`action: ${only}; then ${decision}`.length > PLAN_LINE_MAX)
      return [...notes, `next: ${decision}`, `action: ${only}`];
    return [...notes, `action: ${only}; then ${decision}`];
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
