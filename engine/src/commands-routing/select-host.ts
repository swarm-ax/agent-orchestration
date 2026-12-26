// What a reviewer `select` loads from the host before it ranks: the assets and catalog `check`
// reads, the ledger rows Python parses, and the clock. Read only.
import { dirname, join, resolve as absolute } from "node:path";

import { stamped } from "../commands/ops/check-followups.ts";
import { checkedAssets } from "../commands/ops/check.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { assetsPresent, requireReadablePolicy } from "./assets-shape.ts";
import { selectJournal, watchSelectCheckouts } from "./select-journal.ts";
import { loadSelectLedger, type PendingArchiveWrite, type Row } from "./select-ledger.ts";
import { conflictDefer, deferNow, type RoutingEnv } from "./types.ts";

export type SelectHost = {
  /** The file as written: the ledger's cooldowns are not laid onto it yet. */
  assets: YamlMap;
  catalog: models.Catalog;
  resolve: models.Resolve;
  /** Python reads a time without an offset in the local zone. */
  now: models.Now;
  plansDir: string;
  /** Every row of an event in `EVENTS`, whole and in file order. */
  rows: readonly Row[];
  /** The same for `UNRANKED`, kept apart so that `rows` stays what Python ranks from. */
  unranked: readonly Row[];
  /** Unsaved archive summaries; persisted only when the final answer is native. */
  pending: readonly PendingArchiveWrite[];
  journal: ReturnType<typeof selectJournal>["journal"];
};

/** Python writes a date onto a follow-up that has none. */
function dated(followups: YamlValue | undefined): boolean {
  if (!Array.isArray(followups)) return true;
  return followups.every(
    (entry) =>
      entry instanceof Map &&
      ["recorded_at", "after", "seen_at"].some((key) => stamped(entry.get(key) ?? null)),
  );
}

/** Python stops on a policy it cannot read, under `--repo-dir` too and with no round there. */
function requireReadable(roots: readonly string[]): void {
  try {
    for (const root of roots) requireReadablePolicy(root);
  } catch {
    deferNow("repository policy cannot be read");
  }
}

/** A stop the call can decide before the ledger is read, which costs most of the load. */
export type Early = (host: Pick<SelectHost, "assets" | "plansDir" | "journal">) => void;

function read(
  env: RoutingEnv,
  repoDir: string,
  early: Early | undefined,
  afterRead: (() => void) | undefined,
  extraFiles: readonly string[],
  project?: (assets: YamlMap) => YamlMap,
): SelectHost {
  const given = env.assetsPath;
  // A `..` after a symlink, or a trailing slash, names another file for Python than here.
  if (given.endsWith("/") || `${env.cwd}/${given}`.split("/").includes(".."))
    deferNow("assets path form");
  if (!assetsPresent(env)) deferNow("no assets file");
  const path = absolute(env.cwd, given);
  const roots = [env.repoRoot, repoDir === "" ? "" : absolute(env.cwd, repoDir)].filter(
    (root) => root !== "",
  );
  requireReadable(roots);
  const inputs = selectJournal(env, extraFiles);
  const { journal } = inputs;
  // Time zero: Python's `select` says nothing about a stale catalog index, which `check` does.
  const { assets, local } = checkedAssets(path, 0, false, project, inputs.read);
  if (project === undefined) watchSelectCheckouts(journal, roots, env);
  if (!dated(assets.get("followups"))) deferNow("an undated follow-up would be written");
  // `check` reads the pinned file unmarked; the loader marks which entries the user vouches for.
  const catalog =
    local?.catalog ?? models.loadCatalog(skillFile("catalog.yaml"), path, () => undefined);
  const folder = dirname(path);
  const plansDir = join(folder, "plans");
  const plans = journal.readDir(plansDir);
  if (plans.kind === "dir")
    for (const name of plans.entries)
      if (name.endsWith(".md")) journal.readFile(join(plansDir, name));
  early?.({ assets, plansDir, journal });
  const ledger = loadSelectLedger(folder, env.env, journal, afterRead);
  return {
    assets,
    catalog,
    resolve: models.resolver(catalog),
    now: { ms: Date.now(), offsetMinutes: -new Date().getTimezoneOffset() },
    plansDir,
    rows: ledger.rows,
    unranked: ledger.unranked,
    pending: ledger.pending,
    journal,
  };
}

export function loadSelectHost(
  env: RoutingEnv,
  repoDir = "",
  early?: Early,
  options?: {
    project?: (assets: YamlMap) => YamlMap;
    readonly afterRead?: () => void;
    readonly extraFiles?: readonly string[];
  },
): SelectHost {
  try {
    return read(
      env,
      repoDir,
      early,
      options?.afterRead,
      options?.extraFiles ?? [],
      options?.project,
    );
  } catch (error) {
    // The readers throw their own defers, and a failed read is Python's to report.
    const reason = error instanceof Error ? error.message : "state Python cannot read";
    if (
      reason === "ledger changed" ||
      reason === "ledger changed before scan" ||
      reason === "ledger layout changed during scan"
    )
      conflictDefer(reason);
    return deferNow(reason);
  }
}
