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

/** `_usage_project_policy`: a checkout that declares a policy may switch usage off or cap rows. */
export function requirePlainUsagePolicy(ctx: OpsContext): void {
  if (hasDroppedGitStateEnv(ctx.env)) deferNow("GIT_* variables need Python");
  // As Python: a top level that is no directory, such as a stale `GIT_WORK_TREE`, is not the root.
  const root = checkoutRoot(ctx.cwd, ctx.env);
  const read = (file: PolicyFile): Uint8Array | undefined => {
    const bytes = readPlain(join(root, file));
    if (bytes !== undefined) strictText.decode(bytes);
    return bytes;
  };
  const policy = loadPolicy(root, read, undefined, true);
  if (policy.errors.length > 0 || policy.fields.has("Ledger"))
    deferNow("the checkout ledger policy needs Python");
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

/** A positive integer preference, capped at the default: a YAML float reads here as an integer. */
export function boundOf(assets: YamlMap, key: string, fallback: number): number {
  const ledger = preference(assets, "ledger");
  if (!(ledger instanceof Map) || isWholeDecimal(ledger, key)) return fallback;
  const value = ledger.get(key);
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, fallback)
    : fallback;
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

export function checkUsageLedger(raw: YamlMap, assets: YamlMap, bulk: boolean): void {
  const allowed = bulk
    ? ["usage_enabled", "repo_aliases", "usage_max_rows", "usage_source_bytes"]
    : ["usage_enabled", "repo_aliases"];
  for (const layout of [preference(raw, "ledger"), preference(assets, "ledger")]) {
    if (layout === undefined || layout === null) continue;
    if (!(layout instanceof Map) || [...layout.keys()].some((key) => !allowed.includes(key)))
      deferNow("other ledger preferences change what is written");
  }
}

/** Only T3 exports without terminal runs can skip the observation and attribution readers. */
export function emptyExport(cwd: string, input: string, limit: number): void {
  // This byte cap keeps JSON below Python’s integer digit and recursion limits.
  const bytes = readPlain(fromCwd(cwd, input), Math.min(limit, 512));
  if (bytes === undefined) deferNow("T3 export is missing");
  const root = map(JSON.parse(strictText.decode(bytes)));
  const payload = map(Object.hasOwn(root, "structuredContent") ? root.structuredContent : root);
  if (!Array.isArray(payload.threads) && !Array.isArray(payload.recentRuns))
    deferNow("T3 export needs Python");
  const threads = Array.isArray(payload.threads) ? payload.threads : [];
  for (const node of [payload, ...threads.map(map)]) {
    if (!Array.isArray(node.recentRuns)) continue;
    if (
      node.recentRuns.some((run) =>
        ["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(
          String(map(run).status),
        ),
      )
    )
      deferNow("T3 export has terminal runs");
  }
}

/** Only T3 mapping files with no threads (no explicit IDs or windows) skip session scanning. */
export function emptyMapFrom(cwd: string, args: readonly string[], limit: number): void {
  if (args.length !== 2 || args[0] !== "t3") deferNow("--map-from needs Python");
  const target = args[1] ?? "";
  if (
    target === "" ||
    target.startsWith("~") ||
    target.endsWith("/") ||
    target.split("/").includes("..")
  )
    deferNow("--map-from path needs Python");
  const bytes = readPlain(fromCwd(cwd, target), Math.min(limit, 512));
  if (bytes === undefined) deferNow("--map-from file is missing");
  let parsed: unknown;
  try {
    parsed = JSON.parse(strictText.decode(bytes));
  } catch {
    deferNow("--map-from JSON needs Python");
  }
  const root = map(parsed);
  const payload = map(Object.hasOwn(root, "structuredContent") ? root.structuredContent : root);
  if (!Array.isArray(payload.threads) || payload.threads.length > 0)
    deferNow("--map-from evidence needs Python");
}
