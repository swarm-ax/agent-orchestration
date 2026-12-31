import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { parseArgs, unhintedFlag, type Parsed, type Spec } from "./argv.ts";
import {
  assetReport,
  escalationPreferences,
  groupWarnings,
  plainAssets,
  policyWarning,
  rejected,
  transferring,
} from "./check-asset-report.ts";
import { accountTierReport, checkPolicy, ghWarning, staleInstalls } from "./check-host.ts";
import {
  baseLineage,
  localCatalog,
  offeredVouching,
  checkClock,
  plainBaseCatalog,
  plainCatalogRules,
  routingCatalogFresh,
  type LocalCatalog,
} from "./check-local.ts";
import {
  availabilityLines,
  availableAssets,
  availablePairs,
  catalogHygiene,
  discoveryDriftLines,
  expandDiscovery,
  plainCatalog,
  preferenceWarnings,
  approvalErrors,
  safeApprovalPath,
  readDiscoveryText,
  type DiscoveryDiff,
} from "./check-notes.ts";
import { alternateCheckAssets, runtimeNotes, type RuntimeOptions } from "./check-runtime.ts";
import { bundledExample, mapping, plainMapping } from "./check-yaml.ts";
import { assetsFile, fromCwd, readIfPresent, skillFile } from "./files.ts";
import { finish, opsResult, words, type OpsCommandResult, type OpsContext } from "./result.ts";

const SPEC: Spec = {
  command: "check",
  valued: words("--assets --now --catalog --lockfile --available --previous-discovery"),
  switches: ["--full"],
  required: [],
  paths: words("--assets --catalog --lockfile --previous-discovery"),
};
const MAX_LIST = 1 << 20;
type Yaml = ReturnType<typeof mapping>;
type YamlValue = Parameters<Yaml["set"]>[1];
type Checked = { assets: Yaml; catalog: Yaml; local: LocalCatalog | undefined };
type CheckContext = OpsContext & { runtimeOptions?: RuntimeOptions };

function reportAssets(checked: Yaml): Yaml {
  const safe = escalationPreferences(checked).assets;
  const prefs = safe.get("preferences");
  if (!(prefs instanceof Map)) return safe;
  const copy = new Map<string, YamlValue>();
  prefs.forEach((value, key) => copy.set(key, value));
  copy.delete("approved_fast");
  const assets = new Map<string, YamlValue>();
  safe.forEach((value, key) => assets.set(key, value));
  return assets.set("preferences", copy);
}

function reportErrors(assets: Yaml, catalog: Yaml, path: string): string[] {
  const approvals = approvalErrors(assets, catalog);
  const errors = [...approvals, ...escalationPreferences(assets).errors];
  if (approvals.length > 0 && (!safeApprovalPath(path) || errors.length > 10))
    deferNow("approval error path needs Python's report");
  if (errors.length === 0) return [];
  const action =
    approvals.length === errors.length
      ? `action: fix ${errors[0]?.split(":", 1)[0]} and rerun orch.py check --assets ${path}`
      : `error: ${String(errors.length)} problem(s); action: fix the entries above in catalog.yaml or assets.yaml and rerun check`;
  return [...errors.map((error) => `error: ${error}`), action];
}

type CheckReport = { path: string; tzpath: string | undefined };
function checkDiagnostics(
  assets: Yaml,
  checked: Yaml,
  example: Yaml,
  catalog: Yaml,
  full: boolean,
  { path, tzpath }: CheckReport,
): void {
  const report = assetReport(checked, reportAssets(checked), example, path, full, tzpath);
  if (!plainAssets(report.projected, example, catalog, true))
    deferNow(
      transferring(assets) ? "repository transfers" : "the assets file needs the full check",
    );
  if (report.retro.length > 0) finish(1, report.retro);
  if (report.errors.length === 0) return;
  if (reportErrors(assets, catalog, path).length > 0)
    deferNow("combined assets diagnostics need the full check");
  preferenceWarnings(assets, catalog, path, full);
  finish(1, report.errors);
}

/**
 * The validated assets and merged catalog shared by `check` and the routing commands.
 */
export function checkedAssets(
  full: string,
  now: number,
  every: boolean,
  project?: (assets: Yaml) => Yaml,
  read?: (path: string, max: number) => string | undefined,
  preloaded?: Yaml,
  hasOffers = false,
  catalogPath = skillFile("catalog.yaml"),
  check?: CheckReport,
): Checked {
  const assets =
    preloaded ?? mapping(full, "catalog and assets checks need Python", MAX_LIST, true, read);
  const checked = project?.(assets) ?? assets;
  const catalogText =
    readIfPresent(catalogPath, MAX_LIST) ?? deferNow("catalog and assets checks need Python");
  const shipped = plainMapping(catalogText, true, false, true);
  const routingNow = check === undefined ? now : undefined;
  const local = localCatalog(full, every, MAX_LIST, read, hasOffers, catalogPath, routingNow);
  const catalog = local?.catalog ?? shipped;
  const example = bundledExample();
  if (!plainCatalogRules(catalog)) deferNow("the catalog needs Python's report");
  if (!plainBaseCatalog(shipped, routingNow)) deferNow("the catalog needs Python's report");
  if (check !== undefined) checkDiagnostics(assets, checked, example, catalog, every, check);
  else if (!plainAssets(checked, example, catalog))
    deferNow(
      transferring(assets) ? "repository transfers" : "the assets file needs the full check",
    );
  if (routingNow !== undefined && local === undefined && !routingCatalogFresh(shipped, routingNow))
    deferNow("a catalog index is stale");
  return { assets, catalog, local };
}

/** Python caps these notes together. */
const noteLines = (notes: string[], whole: boolean): string[] =>
  whole || notes.length <= 10 ? notes : deferNow("more notes than check lists");

function cleanCheck(
  { flags, on }: Parsed,
  ctx: CheckContext,
  preloaded?: Yaml,
  pairs?: readonly string[],
  drift?: DiscoveryDiff,
): SelectionResult {
  const { now, day } = checkClock(flags.get("--now"), ctx.now?.() ?? Date.now());
  const every = on.has("--full");
  const path = assetsFile(ctx, flags.get("--assets"));
  const full = fromCwd(ctx.cwd, path);
  const catalogFlag = flags.get("--catalog");
  const catalogPath =
    catalogFlag === undefined ? skillFile("catalog.yaml") : fromCwd(ctx.cwd, catalogFlag);
  const { assets, catalog, local } = checkedAssets(
    full,
    now,
    every,
    availableAssets,
    undefined,
    preloaded,
    (pairs?.length ?? 0) > 0,
    catalogPath,
    { path, tzpath: ctx.env.PYTHONTZPATH },
  );
  const hygiene = catalogHygiene(pairs, assets, catalog, day, every);
  const errors = reportErrors(assets, catalog, path);
  if (errors.length > 0) {
    if (errors[0]?.startsWith("error: assets preferences.approved_") !== true)
      preferenceWarnings(assets, catalog, path, every);
    return handled(1, errors);
  }
  const groups = groupWarnings(assets, catalog, path);
  const warnings = preferenceWarnings(assets, catalog, path, every, hygiene, groups);
  const notes = runtimeNotes(assets.get("preferences"), ctx.env, undefined, ctx.runtimeOptions);
  const discovery =
    pairs === undefined ? [] : availabilityLines(pairs, assets, catalog, local?.ids ?? [], every);
  const driftLines = discoveryDriftLines(drift, every);
  const vouching = offeredVouching(local, assets, pairs, every, ctx.env);
  const tiers = accountTierReport(ctx, full, assets, catalog, now, every);
  const stale = staleInstalls(ctx, flags.get("--lockfile"), now);
  if (tiers === undefined) return deferNow("host report");
  const policy = checkPolicy(ctx, assets, every, tiers.actions.length > 0);
  const gh = ghWarning(ctx);
  const lineage = local?.lineage ?? baseLineage(catalog, every);
  const lines = [
    ...(local?.warnings ?? []),
    ...policy.warnings,
    ...policyWarning(policy.cap),
    ...vouching,
    ...gh,
    ...noteLines([...discovery, ...stale, ...lineage], every || stale.length === 0),
    ...driftLines,
    ...warnings,
    ...tiers.notes,
    ...policy.repairs,
  ];
  if (policy.repairs.length > 0) return handled(1, lines);
  lines.push(
    ...(tiers.actions.length === 0 ? ["ok: catalog and assets valid"] : []),
    ...notes,
    ...tiers.actions,
  );
  return handled(0, lines);
}

function earlyCheck(argv: readonly string[]): SelectionResult | undefined {
  if (argv.length === 1 && argv[0] === "--help")
    return handled(0, [
      "usage: orch.py check [options]",
      "",
      "options:",
      "  -h, --help                 show this help message and exit",
      "  --full                     print every detail line and remove the list caps",
      "  --assets ASSETS",
      "  --now NOW",
      "  --catalog CATALOG",
      "  --lockfile LOCKFILE",
      "  --available PAIRS|@FILE    provider:model pairs or @discovery.json",
      "  --previous-discovery FILE  compare @FILE with an earlier JSON capture",
      "",
      "example: python3 scripts/orch.py check --available claude:claude-opus-5-5",
    ]);
  const unknown = argv.length === 1 ? argv[0] : undefined;
  if (unknown !== undefined && unhintedFlag(SPEC, unknown))
    return handled(
      2,
      [],
      `usage: orch.py [-h] <command> ...\norch.py: error: unrecognized arguments: ${unknown}\nsee python3 ${skillFile("scripts/orch.py")} check --help for supported flags\n`,
    );
  return undefined;
}

export function runCheck(argv: readonly string[], ctx: CheckContext): OpsCommandResult {
  return opsResult(() => {
    const early = earlyCheck(argv);
    if (early !== undefined) return early;
    const parsed = parseArgs(SPEC, argv);
    const alternate = parsed.flags.get("--assets");
    const { runtimeOptions } = ctx;
    const preloaded =
      alternate !== undefined && runtimeOptions?.allowPython === false
        ? alternateCheckAssets(fromCwd(ctx.cwd, alternate), MAX_LIST, runtimeOptions)
        : undefined;
    const available = parsed.flags.get("--available");
    const previous = parsed.flags.get("--previous-discovery");
    if (available === undefined && previous === undefined)
      return plainCatalog(() => cleanCheck(parsed, ctx, preloaded));
    if (available !== undefined && !available.startsWith("@") && previous === undefined)
      return plainCatalog(() => cleanCheck(parsed, ctx, preloaded, availablePairs(available)));
    if (available === undefined || !available.startsWith("@")) {
      return rejected("--previous-discovery", `${previous} (requires --available @discovery.json)`);
    }
    const path = available.slice(1).trimStart();
    if (path === "") return rejected("--available", "@");
    const text = readDiscoveryText(ctx, path, "--available", MAX_LIST);
    if (typeof text !== "string") return text;
    const expanded = expandDiscovery(ctx, path, text, previous, MAX_LIST);
    if ("kind" in expanded) return expanded;
    return plainCatalog(() =>
      cleanCheck(parsed, ctx, preloaded, availablePairs(expanded.pairs.join(",")), expanded.drift),
    );
  });
}
