// Fast-tier default detection and restore-action formatting for live probe (parity with orch_usage_tiers.py).
import { basename, join } from "node:path";

import { preference } from "../../core/assets.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant } from "../../supervision/text.ts";
import { deferNow } from "../shared/result.ts";
import { resolvePoolId } from "./admit.ts";
import { inspectFastTierDefault } from "./probe-accounts.ts";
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
const DATE = String.raw`[0-9]{4}-[0-9]{2}-[0-9]{2}`;
const CLOCK = String.raw`[T ](?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9])?`;
const OFFSET = pythonRegex(String.raw`^${DATE}${CLOCK}(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z`);
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);

export type FastTierDefault = {
  readonly provider: string;
  readonly path: string;
  readonly field: string;
  readonly standard: "default" | "false";
  readonly tier: string;
};

type Backend = "codex" | "claude";
const BACKENDS: readonly (readonly [Backend, string, string, string])[] = [
  ["codex", "config.toml", "codex_home", "CODEX_HOME"],
  ["claude", "settings.json", "config_dir", "CLAUDE_CONFIG_DIR"],
];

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
      const result = inspectFastTierDefault(file, backend, assetsPath);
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

function parseExpiredUntil(entry: YamlMap, nowMs: number): { ms: number; iso: string } {
  // Active, conditional, or tier-specific grants need Python's full approval evaluator.
  if (entry.has("when") || entry.has("tier") || !entry.has("until")) deferNow("fast-tier");
  const until = entry.get("until");
  if (typeof until !== "string" || !OFFSET.test(until)) deferNow("fast-tier");
  const stamp = parseInstant(until);
  if (stamp === undefined || !Number.isSafeInteger(stamp.micros)) deferNow("fast-tier");
  const ms = stamp.micros / 1000;
  if (ms > nowMs) deferNow("fast-tier");
  return { ms, iso: stamp.iso };
}

function expiredGrantDeadline(
  assets: YamlMap,
  provider: string,
  nowMs: number,
): string | undefined {
  const canonical = resolvePoolId(assets, provider);
  const providers = assets.get("providers");
  if (Array.isArray(providers)) {
    for (const p of providers) {
      if (!isMap(p)) continue;
      const id = strOf(p, "id");
      if (has(id) && resolvePoolId(assets, id) === canonical && p.get("service_tier") === "fast")
        deferNow("fast-tier");
    }
  }
  const rawList = preference(assets, "approved_fast");
  if (rawList === undefined || rawList === null) return undefined;
  if (!Array.isArray(rawList)) deferNow("fast-tier");
  let latestMs = -Infinity;
  let latestIso: string | undefined;
  for (const entry of rawList) {
    if (!isMap(entry)) deferNow("fast-tier");
    const target = entry.get("target");
    if (typeof target !== "string" || resolvePoolId(assets, target) !== canonical) continue;
    const { ms, iso } = parseExpiredUntil(entry, nowMs);
    if (ms > latestMs) {
      latestMs = ms;
      latestIso = iso;
    }
  }
  return latestIso;
}

export function fastDefaultActions(
  defaults: readonly FastTierDefault[],
  assets: YamlMap,
  nowMs: number,
): string[] {
  const actions: string[] = [];
  for (const d of defaults) {
    if (d.provider.length > 70 || !PRINTABLE.test(d.provider) || !PRINTABLE.test(d.path))
      deferNow("fast-tier");
    let location = shellQuote(d.path);
    if (location.length > 140) location = `<${basename(d.path)} for ${d.provider}>`;
    const expiry = expiredGrantDeadline(assets, d.provider, nowMs);
    const reason =
      expiry !== undefined
        ? `approval for ${d.provider} expired at ${expiry}`
        : `unapproved fast tier for ${d.provider}`;
    actions.push(`restore ${location} ${d.field} to ${d.standard} (${reason})`);
  }
  return [...new Set(actions)];
}

export function formatTierActions(actions: readonly string[], decision: string): string[] {
  if (actions.length === 0) return [`action: ${decision}`];
  if (actions.length === 1 && actions[0] !== undefined) {
    const only = actions[0];
    if (`action: ${only}; then ${decision}`.length > PLAN_LINE_MAX)
      return [`next: ${decision}`, `action: ${only}`];
    return [`action: ${only}; then ${decision}`];
  }
  if (actions.length > 10) deferNow("fast-tier");
  return [
    ...actions.map((a) => `note: ${a}`),
    `next: ${decision}`,
    "action: apply the service-tier changes listed above; then follow the next step",
  ];
}
