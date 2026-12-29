// What a reviewer `select` loads from the host before it ranks: the assets and catalog `check`
// reads, the ledger rows Python parses, and the clock. Read only.
import { dirname, join, resolve as absolute } from "node:path";

import { checkedAssets } from "../commands/ops/check.ts";
import type { YamlMap } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import {
  assetsPresent,
  assetsDocument,
  projectScopedAliases,
  rankAliases,
  requireClosedAssets,
  withoutItemPreferences,
  requireRankScalars,
} from "./assets-shape.ts";
export { unreadableOffer } from "./assets-shape.ts";
import {
  datedFollowups,
  projectFollowups,
  projectSelectPreferences,
  projectSelectQuotaMetadata,
  withoutOrchestrator,
} from "./select-asset-validation.ts";
import {
  checkSelectPolicies,
  selectJournal,
  watchSelectCheckouts,
  watchSelectPlans,
  type SelectInputs,
} from "./select-journal.ts";
import {
  requireQueryOnly,
  loadSelectLedger,
  type PendingArchiveWrite,
  type Row,
} from "./select-ledger.ts";
import {
  queriesAlone,
  recordedCatalog,
  requireLocalCatalog,
  shippedCatalog,
} from "./select-recorded-catalog.ts";
import { conflictDefer, deferNow, isFinished, ledgerFile, type RoutingEnv } from "./types.ts";

export { saveArchiveCache } from "./select-ledger.ts";

export type SelectHost = {
  /** The file as written: the ledger's cooldowns are not laid onto it yet. */
  assets: YamlMap;
  catalog: models.Catalog;
  resolve: models.Resolve;
  /** Python reads a time without an offset in the local zone. */
  now: models.Now;
  plansDir: string;
  queryPlansDir?: string | undefined;
  ledger: string;
  /** Every row of an event in `EVENTS`, whole and in file order. */
  rows: readonly Row[];
  /** The same for `UNRANKED`, kept apart so that `rows` stays what Python ranks from. */
  unranked: readonly Row[];
  /** Unsaved archive summaries; persisted only when the final answer is native. */
  pending: readonly PendingArchiveWrite[];
  journal: ReturnType<typeof selectJournal>["journal"];
  queryOnly?: boolean;
  /** Under the lock, a catalog Python fails to open once the holds and the run ID pass. */
  catalogLost?: boolean;
  pendingDefer?: string | undefined;
};

/** A stop the call can decide before the ledger is read, which costs most of the load. */
export type Early = (
  host: Pick<SelectHost, "assets" | "plansDir" | "journal">,
  checkoutUnwatched: boolean,
) => void;

/** `ownOrchestratorPrefs`: the caller reads `preferences.orchestrator` itself, so check skips it. */
type UntrackedView = {
  harness: string;
  selectParity?: boolean;
  selectQuotaMetadata?: boolean;
  ownOrchestratorPrefs?: boolean;
  /** No item: the call locks nothing, so it may answer what an item call leaves to Python. */
  lockFree?: boolean;
  query?: boolean;
};

/** Python's view without an assets.yaml: every provider ok at policy normal. */
function firstRunHost(path: string, inputs: SelectInputs) {
  // Reading both records their absence, which `journal.verify` rechecks.
  for (const file of [path, join(dirname(path), "catalog.local.yaml")])
    if (inputs.read(file, 1 << 20) !== undefined) deferNow("a first run with local state");
  const assets: YamlMap = new Map();
  assets.set("providers", []);
  return { assets, local: undefined };
}

/** The defaults `escalate` runs on without an assets file; a local catalog still applies. */
function absentAssets(path: string, inputs: SelectInputs) {
  if (inputs.read(path, 1) !== undefined) deferNow("assets changed");
  const assets: YamlMap = new Map();
  const catalog = shippedCatalog(path, (file) => inputs.read(file, 1 << 20));
  return { assets, local: { catalog } };
}

/**
 * Keep the smaller, previously proven YAML subset for spellings check cannot report on (e.g.
 * quoted effort keys) or does not prove silent. Both readers use the same journal.
 */
function orSelectReader<T>(
  path: string,
  inputs: SelectInputs,
  project: (assets: YamlMap) => YamlMap,
  full: () => T,
) {
  try {
    return full();
  } catch (error) {
    if (
      !(error instanceof Error) ||
      ![
        "YAML needs Python",
        "the assets file needs the full check",
        "the merged catalog needs Python's report",
      ].includes(error.message)
    )
      throw error;
    const source = inputs.read(path, 1 << 20);
    if (source === undefined) throw error;
    const assets = assetsDocument(source);
    requireClosedAssets(project(assets));
    const catalog = shippedCatalog(path, (file) => inputs.read(file, 1 << 20));
    return { assets, local: { catalog } };
  }
}

function untrackedAssets(
  path: string,
  inputs: SelectInputs,
  {
    harness,
    selectParity,
    selectQuotaMetadata,
    ownOrchestratorPrefs,
    lockFree,
    query,
  }: UntrackedView,
  env: RoutingEnv["env"],
) {
  const view = (assets: YamlMap) => {
    const projected = projectFollowups(requireRankScalars(assets, harness, env, selectParity));
    const checked =
      selectParity === true || selectQuotaMetadata === true || query === true
        ? projectSelectQuotaMetadata(projected)
        : projected;
    const sliced = selectParity === true ? projectSelectPreferences(checked) : checked;
    return ownOrchestratorPrefs === true ? withoutOrchestrator(sliced) : sliced;
  };
  const closed =
    lockFree === true
      ? (assets: YamlMap) => withoutItemPreferences(projectFollowups(assets))
      : projectFollowups;
  const host = orSelectReader(path, inputs, closed, () =>
    checkedAssets(path, 0, false, view, inputs.read),
  );
  return { ...host, assets: rankAliases(host.assets, harness) };
}

function isQuery(view?: UntrackedView): boolean {
  return view?.query === true;
}

/** The untracked ranking and read-only item queries accept first-run defaults. */
function isFirstRun(env: RoutingEnv, untracked: UntrackedView | undefined): boolean {
  if (assetsPresent(env)) return false;
  if (untracked?.lockFree !== true && !isQuery(untracked)) deferNow("no assets file");
  return true;
}

function loadCheckedAssets(
  path: string,
  inputs: SelectInputs,
  project: ((assets: YamlMap) => YamlMap) | undefined,
  untracked: UntrackedView | undefined,
  tracked: { harness: string } | undefined,
  env: RoutingEnv,
  bare: boolean | undefined,
) {
  if (bare === true && !assetsPresent(env)) return absentAssets(path, inputs);
  if (isFirstRun(env, untracked)) return firstRunHost(path, inputs);
  if (untracked !== undefined) return untrackedAssets(path, inputs, untracked, env.env);
  if (project === undefined && tracked !== undefined) {
    const { harness } = tracked;
    const checked = checkedAssets(
      path,
      0,
      false,
      (assets) =>
        projectSelectQuotaMetadata(
          projectFollowups(projectScopedAliases(assets, harness)),
          env.queryFiles?.ranged,
        ),
      inputs.read,
    );
    return { ...checked, assets: rankAliases(checked.assets, harness) };
  }
  return checkedAssets(path, 0, false, project, inputs.read);
}

function policyMode(repoDir: string, untracked?: UntrackedView, tracked?: { readOnly?: boolean }) {
  if (untracked?.selectParity === true) return "rank";
  return tracked?.readOnly === true && repoDir === "" ? "item" : "strict";
}

function selectAssetsPath(env: RoutingEnv): string {
  const given = env.assetsPath;
  // A `..` after a symlink, or a trailing slash, names another file for Python than here.
  if (given.endsWith("/") || `${env.cwd}/${given}`.split("/").includes(".."))
    deferNow("assets path form");
  return absolute(env.cwd, given);
}

function rankingFiles(
  env: RoutingEnv,
  path: string,
  local: models.Catalog | undefined,
  inputs: SelectInputs,
) {
  // `check` reads the pinned file unmarked; the loader marks which entries the user vouches for.
  const recorded = recordedCatalog(env, path, inputs);
  const catalog =
    env.queryFiles?.catalog ?? recorded.catalog ?? local ?? shippedCatalog(path, () => undefined);
  const folder = dirname(path);
  const plansDir = join(folder, "plans");
  const queryPlansDir = env.queryFiles?.plansDir;
  const plansDefer = watchSelectPlans(inputs.journal, queryPlansDir ?? plansDir);
  return { catalog, catalogLost: recorded.lost, folder, plansDir, queryPlansDir, plansDefer };
}

function rankingInputs(env: RoutingEnv, captured: SelectInputs | undefined): SelectInputs {
  return captured ?? env.queryFiles?.inputs ?? selectJournal();
}

function read(
  env: RoutingEnv,
  repoDir: string,
  early: Early | undefined,
  afterRead: (() => void) | undefined,
  captured: SelectInputs | undefined,
  project?: (assets: YamlMap) => YamlMap,
  untracked?: UntrackedView,
  tracked?: { harness: string; readOnly?: boolean },
  bare?: boolean,
): SelectHost {
  const path = selectAssetsPath(env);
  requireLocalCatalog(env, path);
  const roots = [env.repoRoot, repoDir === "" ? "" : absolute(env.cwd, repoDir)].filter(
    (root) => root !== "",
  );
  const inputs = rankingInputs(env, captured);
  const mode = policyMode(repoDir, untracked, tracked);
  const { journal } = inputs;
  // Time zero: Python's `select` says nothing about a stale catalog index, which `check` does.
  const { assets, local } = loadCheckedAssets(path, inputs, project, untracked, tracked, env, bare);
  models.requirePortableApprovals(assets);
  let queryOnly = checkSelectPolicies(
    inputs.journal,
    roots,
    captured === undefined ? undefined : env.repoRoot,
    mode,
    () => {
      // A fallback ranking view can mask invalid pools. Only accept a policy
      // hold when the original document passes validation and has no aliases.
      const raw = checkedAssets(path, 0, false, undefined, inputs.read).assets;
      requireClosedAssets(raw);
      const providers = raw.get("providers");
      const seen = new Set<string>();
      if (Array.isArray(providers))
        for (const pool of providers) {
          const id = pool instanceof Map ? pool.get("id") : undefined;
          if (typeof id !== "string" || seen.has(id)) deferNow("ambiguous provider");
          seen.add(id);
        }
      if (!journal.verify()) deferNow("policy inputs changed");
    },
  );
  const watchDefer =
    !untracked && project === undefined
      ? watchSelectCheckouts(
          journal,
          roots,
          env,
          mode === "item"
            ? () => {
                queryOnly = true;
              }
            : undefined,
        )
      : undefined;
  if (!datedFollowups(assets.get("followups"))) deferNow("an undated follow-up would be written");
  const { catalog, catalogLost, folder, plansDir, queryPlansDir, plansDefer } = rankingFiles(
    env,
    path,
    local?.catalog,
    inputs,
  );
  early?.({ assets, plansDir, journal }, watchDefer !== undefined);
  const file = ledgerFile(env, folder);
  if (queryOnly) requireQueryOnly(journal, file, env);
  const ledger = loadSelectLedger(
    file,
    env.env,
    journal,
    afterRead,
    isQuery(untracked) || queriesAlone(env),
  );
  const pendingDefer = watchDefer ?? plansDefer ?? ledger.pendingDefer;
  return {
    assets,
    catalog,
    resolve: models.resolver(catalog),
    now: {
      ms: env.clock?.ms ?? Date.now(),
      offsetMinutes: env.clock?.offsetMinutes ?? -new Date().getTimezoneOffset(),
    },
    plansDir,
    queryPlansDir,
    ledger: file,
    rows: ledger.rows,
    unranked: ledger.unranked,
    queryOnly,
    catalogLost,
    pending: queryOnly ? [] : ledger.pending,
    journal,
    ...(pendingDefer === undefined ? {} : { pendingDefer }),
  };
}

export function loadSelectHost(
  env: RoutingEnv,
  repoDir = "",
  early?: Early,
  options?: {
    project?: (assets: YamlMap) => YamlMap;
    readonly untracked?: UntrackedView;
    readonly tracked?: { harness: string; readOnly?: boolean };
    readonly afterRead?: () => void;
    readonly inputs?: SelectInputs;
    /** Reads a host without an assets file on the defaults instead of deferring. */
    readonly bare?: boolean;
  },
): SelectHost {
  try {
    return read(
      env,
      repoDir,
      early,
      options?.afterRead,
      options?.inputs,
      options?.project,
      options?.untracked,
      options?.tracked,
      options?.bare,
    );
  } catch (error) {
    if (isFinished(error)) throw error;
    // The readers throw their own defers, and a failed read is Python's to report.
    const reason = error instanceof Error ? error.message : "state Python cannot read";
    if (
      reason === "ledger changed" ||
      reason === "ledger changed before scan" ||
      reason === "ledger layout changed during scan" ||
      reason === "ledger rewritten during scan" ||
      reason === "archive changed during scan" ||
      reason === "ledger rotated while reading"
    )
      conflictDefer(reason);
    return deferNow(reason);
  }
}
