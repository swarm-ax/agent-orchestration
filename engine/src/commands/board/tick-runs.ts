import { closeSync } from "node:fs";

import type { YamlMap } from "../../core/yaml.ts";
import type { PendingReducedWrite } from "../../host/ledger-cache.ts";
import type { AssetsView } from "../../host/types.ts";
import { checkStorage } from "../ledger/log-assets.ts";
import { archivesOf, located, named, openSegment } from "../ledger/reader.ts";
import { deferNow } from "../selection/types.ts";
import { mayBeFast } from "./tick-quirks.ts";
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
): boolean {
  let fast = false;
  for (const entry of summary.fastRows)
    if (active.has(entry.tier_thread))
      fast = mayBeFast(catalog, view, entry, entry.service_tier) || fast;
  for (const [thread, provider] of summary.stdPairs)
    if (active.has(thread)) view?.canonicalProvider(provider);
  return fast;
}

function checkArchives(
  view: AssetsView | undefined,
  catalog: YamlMap,
  active: ReadonlySet<string>,
  listed: readonly string[],
  options: FastRunsOptions,
): { staged: PendingReducedWrite[]; fast: boolean } {
  const staged: PendingReducedWrite[] = [];
  let fast = false;
  for (const archive of listed) {
    const loaded = loadTierArchive(archive, options.env, options.nowNs);
    fast = applySummary(view, catalog, active, loaded.value) || fast;
    if (loaded.pending !== undefined) staged.push(loaded.pending);
  }
  return { staged, fast };
}

export function hasFastRuns(
  view: AssetsView | undefined,
  catalog: YamlMap,
  ledger: string,
  active: ReadonlySet<string>,
  options: FastRunsOptions = {},
): boolean {
  if (active.size === 0) return false;
  checkCatalog(view, catalog);
  return readFastRuns(view, catalog, ledger, active, options, true);
}

function readFastRuns(
  view: AssetsView | undefined,
  catalog: YamlMap,
  ledger: string,
  active: ReadonlySet<string>,
  options: FastRunsOptions,
  retry: boolean,
): boolean {
  const fail = (_kind: string, reason: string): never => deferNow(reason);
  const real = located(ledger, fail);
  if (real === undefined) return false;
  const activeSeg = openSegment(real, fail);
  let staged: PendingReducedWrite[];
  let fast: boolean;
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
      return readFastRuns(view, catalog, ledger, active, options, false);
    }
    ({ staged, fast } = checkArchives(view, catalog, active, listed, options));
    if (activeSeg !== undefined)
      scanTierFd(activeSeg.fd, (row, thread, tier) => {
        if (active.has(thread)) fast = mayBeFast(catalog, view, row, tier) || fast;
      });
    options.afterRead?.();
    const after = archivesOf(real, fail);
    if (!current() || after.join("\n") !== listed.join("\n")) {
      if (!firstWrite() || after.length > 0 || archivesOf(real, fail).length > 0)
        deferNow("ledger rotated while reading");
      const { afterRead: _afterRead, ...retryOptions } = options;
      return readFastRuns(view, catalog, ledger, active, retryOptions, false);
    }
  } finally {
    if (activeSeg !== undefined) closeSync(activeSeg.fd);
  }
  if (options.pending !== undefined) for (const item of staged) options.pending.push(item);
  return fast;
}
