// What a reviewer `select` loads from the host before it ranks: the assets and catalog `check`
// reads, the ledger rows Python parses, and the clock. Read only.
import { dirname, join, resolve as absolute } from "node:path";

import { checkedAssets } from "../commands/ops/check.ts";
import type { YamlMap } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import {
  assetsPresent,
  assetsDocument,
  projectScopedAliases,
  rankAliases,
  requireClosedAssets,
  requireRankScalars,
} from "./assets-shape.ts";
export { unreadableOffer } from "./assets-shape.ts";
import { datedFollowups, projectFollowups } from "./select-followups.ts";
import {
  checkSelectPolicies,
  selectJournal,
  watchSelectCheckouts,
  watchSelectPlans,
  type SelectInputs,
} from "./select-journal.ts";
import { loadSelectLedger, type PendingArchiveWrite, type Row } from "./select-ledger.ts";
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
  ledger: string;
  /** Every row of an event in `EVENTS`, whole and in file order. */
  rows: readonly Row[];
  /** The same for `UNRANKED`, kept apart so that `rows` stays what Python ranks from. */
  unranked: readonly Row[];
  /** Unsaved archive summaries; persisted only when the final answer is native. */
  pending: readonly PendingArchiveWrite[];
  journal: ReturnType<typeof selectJournal>["journal"];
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
  ownOrchestratorPrefs?: boolean;
  firstRun?: boolean;
};

function withoutOrchestrator(assets: YamlMap): YamlMap {
  const preferences = assets.get("preferences");
  if (!(preferences instanceof Map) || !preferences.has("orchestrator")) return assets;
  const rest: YamlMap = new Map();
  preferences.forEach((value, key) => {
    if (key !== "orchestrator") rest.set(key, value);
  });
  return new Map(assets).set("preferences", rest);
}

/** Python's view without an assets.yaml: every provider ok at policy normal. */
function firstRunHost(path: string, inputs: SelectInputs) {
  // Reading both records their absence, which `journal.verify` rechecks.
  for (const file of [path, join(dirname(path), "catalog.local.yaml")])
    if (inputs.read(file, 1 << 20) !== undefined) deferNow("a first run with local state");
  const assets: YamlMap = new Map();
  assets.set("providers", []);
  return { assets, local: undefined };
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
  keepReason = false,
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
    let assets: YamlMap;
    try {
      assets = assetsDocument(source);
      requireClosedAssets(project(assets));
    } catch (retried) {
      // An item call keeps the full check's reason, which says more than the smaller reader's.
      throw keepReason ? error : retried;
    }
    const catalog = models.loadCatalog(skillFile("catalog.yaml"), path, (file) =>
      inputs.read(file, 1 << 20),
    );
    return { assets, local: { catalog } };
  }
}

function untrackedAssets(
  path: string,
  inputs: SelectInputs,
  { harness, selectParity, ownOrchestratorPrefs }: UntrackedView,
  env: RoutingEnv["env"],
) {
  const view = (assets: YamlMap) => {
    const checked = projectFollowups(requireRankScalars(assets, harness, env, selectParity));
    return ownOrchestratorPrefs === true ? withoutOrchestrator(checked) : checked;
  };
  const host = orSelectReader(path, inputs, projectFollowups, () =>
    checkedAssets(path, 0, false, view, inputs.read),
  );
  return { ...host, assets: rankAliases(host.assets, harness) };
}

/** Only the untracked ranking answers without an assets.yaml. */
function isFirstRun(env: RoutingEnv, untracked: UntrackedView | undefined): boolean {
  if (assetsPresent(env)) return false;
  if (untracked?.firstRun !== true) deferNow("no assets file");
  return true;
}

function loadCheckedAssets(
  path: string,
  inputs: SelectInputs,
  project: ((assets: YamlMap) => YamlMap) | undefined,
  untracked: UntrackedView | undefined,
  tracked: { harness: string } | undefined,
  env: RoutingEnv["env"],
) {
  if (untracked !== undefined) return untrackedAssets(path, inputs, untracked, env);
  if (project === undefined && tracked !== undefined) {
    const { harness } = tracked;
    const scoped = (assets: YamlMap) => projectFollowups(projectScopedAliases(assets, harness));
    const checked = orSelectReader(
      path,
      inputs,
      scoped,
      () => checkedAssets(path, 0, false, scoped, inputs.read),
      true,
    );
    return { ...checked, assets: rankAliases(checked.assets, harness) };
  }
  return checkedAssets(path, 0, false, project, inputs.read);
}

function read(
  env: RoutingEnv,
  repoDir: string,
  early: Early | undefined,
  afterRead: (() => void) | undefined,
  captured: SelectInputs | undefined,
  project?: (assets: YamlMap) => YamlMap,
  untracked?: UntrackedView,
  tracked?: { harness: string },
): SelectHost {
  const given = env.assetsPath;
  // A `..` after a symlink, or a trailing slash, names another file for Python than here.
  if (given.endsWith("/") || `${env.cwd}/${given}`.split("/").includes(".."))
    deferNow("assets path form");
  const firstRun = isFirstRun(env, untracked);
  const path = absolute(env.cwd, given);
  const roots = [env.repoRoot, repoDir === "" ? "" : absolute(env.cwd, repoDir)].filter(
    (root) => root !== "",
  );
  const inputs = captured ?? selectJournal();
  checkSelectPolicies(inputs.journal, roots, captured === undefined ? undefined : env.repoRoot);
  const { journal } = inputs;
  // Time zero: Python's `select` says nothing about a stale catalog index, which `check` does.
  const { assets, local } = firstRun
    ? firstRunHost(path, inputs)
    : loadCheckedAssets(path, inputs, project, untracked, tracked, env.env);
  const watchDefer =
    !untracked && project === undefined ? watchSelectCheckouts(journal, roots, env) : undefined;
  if (!datedFollowups(assets.get("followups"))) deferNow("an undated follow-up would be written");
  // `check` reads the pinned file unmarked; the loader marks which entries the user vouches for.
  const catalog =
    local?.catalog ?? models.loadCatalog(skillFile("catalog.yaml"), path, () => undefined);
  const folder = dirname(path);
  const plansDir = join(folder, "plans");
  const plansDefer = watchSelectPlans(journal, plansDir);
  early?.({ assets, plansDir, journal }, watchDefer !== undefined);
  const file = ledgerFile(env, folder);
  const ledger = loadSelectLedger(file, env.env, journal, afterRead);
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
    ledger: file,
    rows: ledger.rows,
    unranked: ledger.unranked,
    pending: ledger.pending,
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
    readonly tracked?: { harness: string };
    readonly afterRead?: () => void;
    readonly inputs?: SelectInputs;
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
