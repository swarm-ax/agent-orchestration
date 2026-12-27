import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { parseArgs, type Parsed, type Spec } from "./argv.ts";
import { plainAssets, rejected } from "./check-data.ts";
import { currentGh, plainAccounts, plainPolicy, recentInstall } from "./check-host.ts";
import { localCatalog, type LocalCatalog } from "./check-local.ts";
import { plainCatalog, preferenceWarnings, retirementWarnings } from "./check-notes.ts";
import { alternateCheckAssets, runtimeNotes, type RuntimeOptions } from "./check-runtime.ts";
import { mapping, pinned } from "./check-yaml.ts";
import { assetsFile, fromCwd, readBounded, textOf } from "./files.ts";
import { opsResult, words, type OpsCommandResult, type OpsContext } from "./result.ts";

const SPEC: Spec = {
  command: "check",
  valued: words("--assets --now --catalog --lockfile --available --previous-discovery"),
  switches: ["--full"],
  required: [],
  paths: words("--assets --catalog --lockfile --previous-discovery"),
};
const MAX_LIST = 1 << 20;
// Update with the files; the date is the oldest catalog index plus the days before it draws a note.
const CATALOG_SHA = "82e0c58e3ac6274372b791fc672017bd47925f5fd754a3d979f05dfd7d96184c";
const EXAMPLE_SHA = "eff0aeb4204260bbca1021c116277d5542372460c05279da4f8c90c7bfdded83";
const FRESH_UNTIL = Date.parse("2026-11-20T00:00:00Z") + 89 * 86_400_000;
type Yaml = ReturnType<typeof mapping>;
type Checked = { assets: Yaml; catalog: Yaml; example: Yaml; local: LocalCatalog | undefined };
type CheckContext = OpsContext & { runtimeOptions?: RuntimeOptions };

/**
 * The assets and merged catalog `check` reads, for an assets file it finds nothing to say about;
 * anything else defers.
 */
export function checkedAssets(
  full: string,
  now: number,
  every: boolean,
  project?: (assets: Yaml) => Yaml,
  read?: (path: string, max: number) => string | undefined,
  preloaded?: Yaml,
): Checked {
  const assets =
    preloaded ??
    mapping(full, "catalog and assets checks need Python", MAX_LIST, project !== undefined, read);
  const checked = project?.(assets) ?? assets;
  const shipped = pinned("catalog.yaml", CATALOG_SHA, MAX_LIST);
  const local = localCatalog(full, now, every, MAX_LIST, read);
  const catalog = local?.catalog ?? shipped;
  const example = pinned("assets/assets.example.yaml", EXAMPLE_SHA, MAX_LIST);
  if (!plainAssets(checked, example, catalog)) deferNow("the assets file needs the full check");
  if (local === undefined && now >= FRESH_UNTIL) deferNow("a catalog index is stale");
  return { assets, catalog, example, local };
}

function cleanCheck({ flags, on }: Parsed, ctx: CheckContext, preloaded?: Yaml): SelectionResult {
  if (flags.has("--now") || flags.has("--catalog")) deferNow("these flags need Python");
  const now = ctx.now?.() ?? Date.now();
  const path = assetsFile(ctx, flags.get("--assets"));
  const full = fromCwd(ctx.cwd, path);
  const { assets, catalog, example, local } = checkedAssets(
    full,
    now,
    on.has("--full"),
    undefined,
    undefined,
    preloaded,
  );
  const warnings = preferenceWarnings(assets, catalog, path, on.has("--full"));
  const notes = runtimeNotes(assets.get("preferences"), ctx.env, undefined, ctx.runtimeOptions);
  const quiet =
    plainPolicy(ctx) &&
    plainAccounts(ctx, assets.get("providers") ?? []) &&
    recentInstall(ctx, flags.get("--lockfile"), now) &&
    currentGh(ctx);
  const ok = "ok: catalog and assets valid";
  const lines = [
    ...(local?.lines ?? []),
    ...warnings,
    ...retirementWarnings(assets, example),
    ok,
    ...notes,
  ];
  return quiet ? handled(0, lines) : deferNow("host report");
}

export function runCheck(argv: readonly string[], ctx: CheckContext): OpsCommandResult {
  return opsResult(() => {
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
    if (available === undefined || !available.startsWith("@")) {
      if (previous === undefined) return deferNow("--available pairs need Python");
      return rejected("--previous-discovery", `${previous} (requires --available @discovery.json)`);
    }
    const path = available.slice(1).trimStart();
    if (path === "") return rejected("--available", "@");
    const read = readBounded(fromCwd(ctx.cwd, path), MAX_LIST);
    const unreadable = read === "directory" || read === "error";
    const garbled = typeof read !== "string" && read.length <= MAX_LIST;
    if (unreadable || (garbled && textOf(read, MAX_LIST) === undefined))
      return rejected("--available", path);
    return deferNow("a readable discovery file continues into the full check");
  });
}
