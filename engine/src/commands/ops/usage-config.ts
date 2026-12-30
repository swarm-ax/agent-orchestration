import { dirname, join, resolve } from "node:path";

import {
  ASSETS_ENV,
  hasDroppedGitStateEnv,
  loadAssets,
  loadPolicy,
  preference,
  type PolicyFile,
  type YamlMap,
} from "../../core/entry.ts";
import { isWholeDecimal } from "../../core/yaml-decimals.ts";
import { effectivePreferences, poolsOf } from "../../host/assets.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
export { flagStamp };
import { parseJson } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import { assetsFile, checkoutRoot, fromCwd, readIfPresent } from "./files.ts";
import { words, type OpsContext } from "./result.ts";
import { map } from "./usage-codex.ts";
import { physical, readPlain, requireQuietPlans, skillVersion } from "./usage-store.ts";

const strictText = new TextDecoder("utf-8", { fatal: true });

export function readUsageAssets(
  flag: string | undefined,
  ctx: OpsContext,
): { assetsArg: string; raw: YamlMap; assets: YamlMap } {
  const assetsArg = assetsFile(ctx, flag);
  const path = fromCwd(ctx.cwd, assetsArg);
  const load = loadAssets(
    path,
    (file) => {
      const text = readIfPresent(file, 1 << 20);
      return text === undefined ? undefined : Buffer.from(text);
    },
    true,
  );
  if (!load.ok) return deferNow(load.message);
  const raw = load.assets;
  poolsOf(raw.get("providers")); // A duplicate provider stops Python before the telemetry check.
  const assets = effectivePreferences(raw, { ...ctx, assetsPath: assetsArg });
  return { assetsArg, raw, assets };
}

export type UsageBounds = { usage_source_bytes?: number; usage_max_rows?: number };
export type UsagePolicy = UsageBounds & { usage_enabled?: boolean };

/** The checkout can disable telemetry or lower one of the user's capture limits. */
export function usagePolicy(ctx: OpsContext): UsagePolicy {
  if (hasDroppedGitStateEnv(ctx.env)) deferNow("GIT_* variables need Python");
  // As Python: a top level that is no directory, such as a stale `GIT_WORK_TREE`, is not the root.
  const root = checkoutRoot(ctx.cwd, ctx.env);
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const bytes = readPlain(join(root, file));
    if (bytes !== undefined) strictText.decode(bytes);
    return bytes;
  };
  const policy = loadPolicy(root, read, undefined, true);
  if (policy.errors.length > 0) deferNow("the checkout ledger policy needs Python");
  const raw = policy.fields.get("Ledger");
  if (raw === undefined) return {};
  const parsed = parseJson(raw);
  if (parsed === undefined || parsed !== map(parsed))
    deferNow("the checkout ledger policy needs Python");
  const result: UsagePolicy = {};
  for (const [key, value] of Object.entries(map(parsed))) {
    if (key === "usage_enabled" && typeof value === "boolean") result[key] = value;
    else if (
      (key === "usage_max_rows" || key === "usage_source_bytes") &&
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value > 0
    )
      result[key] = value;
    else deferNow("the checkout ledger policy needs Python");
  }
  return result;
}

/** `get_now(--now).isoformat(timespec="seconds")`; the wall clock needs the zone Python would use. */
function stampOf(flags: ReadonlyMap<string, string>, ctx: OpsContext): string {
  const given = flags.get("--now");
  if (given !== undefined) return flagStamp(given);
  if (ctx.env.TZ !== process.env.TZ) deferNow("the time zone needs Python");
  return localStamp(new Date(ctx.now?.() ?? Date.now()));
}

type Ledger = { ledger: string; ts: string; version: string };

/** What every capture needs first: quiet plans, no repo policy, the stamp and the ledger path. */
export function workspace(
  flags: ReadonlyMap<string, string>,
  ctx: OpsContext,
  assetsArg: string,
  attributes: boolean,
): Ledger {
  if (assetsArg.startsWith("//")) deferNow("the assets path form needs Python");
  const cwd = physical(ctx.cwd);
  const beside = dirname(resolve(cwd, assetsArg));
  const plans = flags.get("--plans-dir");
  if (plans?.startsWith("~") === true) deferNow("the plans path form needs Python");
  requireQuietPlans(plans === undefined ? join(beside, "plans") : fromCwd(cwd, plans), attributes);
  const ts = stampOf(flags, ctx);
  const own = flags.get("--ledger");
  const ledger = own === undefined ? join(beside, "ledger.jsonl") : fromCwd(cwd, own);
  return { ledger, ts, version: skillVersion() };
}

/** A valid local preference can replace the default; checkout policy can only lower it. */
export function boundOf(
  assets: YamlMap,
  key: keyof UsageBounds,
  fallback: number,
  policy?: UsageBounds,
): number {
  const ledger = preference(assets, "ledger");
  const value = ledger instanceof Map && !isWholeDecimal(ledger, key) ? ledger.get(key) : undefined;
  const local =
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
  return Math.min(local, policy?.[key] ?? local);
}

/** `join` and `resolve` would read these forms differently from the system or from Python. */
export function requirePlainPaths(flags: ReadonlyMap<string, string>, ctx: OpsContext): void {
  const given = words("--input --sessions --ledger --assets --plans-dir").map((name) =>
    flags.get(name),
  );
  const override = ctx.env[ASSETS_ENV];
  const env = [ctx.env.HOME, override === "" ? undefined : override];
  for (const path of [...given, ...env]) {
    if (path === undefined) continue;
    const odd = path === "" || path.startsWith("~") || path.endsWith("/");
    if (odd || path.split("/").includes("..")) deferNow("a path form needs Python");
  }
}

export function checkUsageLedger(raw: YamlMap, assets: YamlMap, splitImport: boolean): void {
  const allowed = ["usage_enabled", "repo_aliases", "usage_max_rows", "usage_source_bytes"];
  if (splitImport) allowed.push("layout", "retention_enabled");
  for (const layout of [preference(raw, "ledger"), preference(assets, "ledger")]) {
    if (layout === undefined || layout === null) continue;
    if (!(layout instanceof Map) || [...layout.keys()].some((key) => !allowed.includes(key)))
      deferNow("other ledger preferences change what is written");
  }
}

/** The resolved `--plans-dir`, or `plans/` beside the assets file. */
export function plansDirOf(
  flags: ReadonlyMap<string, string>,
  ctx: OpsContext,
  assetsArg: string,
): string {
  const beside = dirname(resolve(ctx.cwd, assetsArg));
  const plans = flags.get("--plans-dir");
  return plans === undefined ? join(beside, "plans") : fromCwd(ctx.cwd, plans);
}
