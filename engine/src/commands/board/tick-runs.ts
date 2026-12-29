// `_tier_run_actions` for the threads at work, in one pass over the usage rows of the ledger and its
// archives. A usage row of a thread at work that names a tier other than a standard one may print
// an action and append friction to the ledger, so it defers before the lock.
import { closeSync } from "node:fs";

import type { YamlMap } from "../../core/yaml.ts";
import type { PendingReducedWrite } from "../../host/ledger-cache.ts";
import type { AssetsView } from "../../host/types.ts";
import { checkStorage } from "../ledger/log-assets.ts";
import { archivesOf, located, named, openSegment } from "../ledger/reader.ts";
import { deferNow } from "../selection/types.ts";
import { requireStandardRun } from "./tick-quirks.ts";
import { loadTierArchive, scanTierFd, type TierSummary } from "./tick-runs-scan.ts";

export type FastRunsOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly pending?: PendingReducedWrite[];
  readonly afterRead?: () => void;
  readonly nowNs?: () => bigint;
};

function checkCatalog(view: AssetsView | undefined, catalog: YamlMap): void {
  if (view !== undefined) checkStorage(view.raw);
  // `_tier_context` weighs a T3 run under its model's family, a dict key `_provider_quirk` looks up.
  const models = catalog.get("models");
  for (const model of Array.isArray(models) ? models : []) {
    const family = model instanceof Map ? model.get("family") : undefined;
    if (Array.isArray(family) || family instanceof Map) deferNow("catalog family needs Python");
  }
}

function applySummary(
  view: AssetsView | undefined,
  catalog: YamlMap,
  active: ReadonlySet<string>,
  summary: TierSummary,
): void {
  for (const entry of summary.fastRows)
    if (active.has(entry.tier_thread)) requireStandardRun(catalog, view, entry, entry.service_tier);
  for (const [thread, provider] of summary.stdPairs)
    if (active.has(thread)) view?.canonicalProvider(provider);
}

function checkArchives(
  view: AssetsView | undefined,
  catalog: YamlMap,
  active: ReadonlySet<string>,
  listed: readonly string[],
  options: FastRunsOptions,
): PendingReducedWrite[] {
  const staged: PendingReducedWrite[] = [];
  for (const archive of listed) {
    const loaded = loadTierArchive(archive, options.env, options.nowNs);
    applySummary(view, catalog, active, loaded.value);
    if (loaded.pending !== undefined) staged.push(loaded.pending);
  }
  return staged;
}

export function requireNoFastRuns(
  view: AssetsView | undefined,
  catalog: YamlMap,
  ledger: string,
  active: ReadonlySet<string>,
  options: FastRunsOptions = {},
): void {
  if (active.size === 0) return;
  checkCatalog(view, catalog);
  readFastRuns(view, catalog, ledger, active, options, true);
}

function readFastRuns(
  view: AssetsView | undefined,
  catalog: YamlMap,
  ledger: string,
  active: ReadonlySet<string>,
  options: FastRunsOptions,
  retry: boolean,
): void {
  const fail = (_kind: string, reason: string): never => deferNow(reason);
  const real = located(ledger, fail);
  if (real === undefined) return;
  const activeSeg = openSegment(real, fail);
  let staged: PendingReducedWrite[];
  try {
    const listed = archivesOf(real, fail);
    const current = (): boolean => {
      const now = named(real, fail);
      return now?.ino === activeSeg?.stat.ino && now?.dev === activeSeg?.stat.dev;
    };
    const firstWrite = (): boolean => retry && activeSeg === undefined && listed.length === 0;
    if (!current()) {
      if (!firstWrite() || archivesOf(real, fail).length > 0)
        deferNow("ledger rotated while reading");
      readFastRuns(view, catalog, ledger, active, options, false);
      return;
    }
    staged = checkArchives(view, catalog, active, listed, options);
    if (activeSeg !== undefined)
      scanTierFd(activeSeg.fd, (row, thread, tier) => {
        if (active.has(thread)) requireStandardRun(catalog, view, row, tier);
      });
    options.afterRead?.();
    const after = archivesOf(real, fail);
    if (!current() || after.join("\n") !== listed.join("\n")) {
      if (!firstWrite() || after.length > 0 || archivesOf(real, fail).length > 0)
        deferNow("ledger rotated while reading");
      const { afterRead: _afterRead, ...retryOptions } = options;
      readFastRuns(view, catalog, ledger, active, retryOptions, false);
      return;
    }
  } finally {
    if (activeSeg !== undefined) closeSync(activeSeg.fd);
  }
  if (options.pending !== undefined) for (const item of staged) options.pending.push(item);
}
