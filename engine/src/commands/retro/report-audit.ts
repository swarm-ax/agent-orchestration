// `_report_ledger_gaps` and `_report_ledger_drops` of the plain report, with the repository aliases
// and daily thresholds they read.
import { join } from "node:path";

import { deferNow, type RetroEnv } from "../../commands-retro/types.ts";
import { preference } from "../../core/assets.ts";
import { reportAudit, requireDailyDefaults, type Cutoff } from "../ledger/audit.ts";
import { historyAssets } from "../ledger/history-assets.ts";
import { checkEvidence, evidenceSpec } from "../plans/close-store.ts";
import type { Row } from "./ledger.ts";

type Scope = { repo: string; assetsPath: string; folder: string; since: Cutoff };

export function auditReport(
  env: RetroEnv,
  scope: Scope,
  entries: readonly (readonly [number, Row])[],
  now: number,
): { lines: string[]; action: string; archive: () => string } {
  const vars = env.env ?? {};
  // Days are counted in this process's zone, so the caller's `TZ` must match it.
  if (vars.TZ !== process.env.TZ) deferNow("TZ differs from process TZ");
  const assets = historyAssets(env.cwd, scope.assetsPath, vars, () => {}, false);
  requireDailyDefaults(assets.assets);
  if (assets.hasLedgerPolicy === true) deferNow("a repository Ledger policy");
  const found = reportAudit(entries, new Date(now), {
    repo: scope.repo,
    repoKey: (name) => assets.repoKey(name),
    snapshotRepo: (name) => assets.snapshotRepo(name),
    plansDir: join(scope.folder, "plans"),
    since: scope.since,
  });
  // What archiving the answer adds to stderr; a store that would run writes, so it defers.
  const archive = (): string => {
    const store = evidenceSpec(preference(assets.assets, "evidence_store"));
    return checkEvidence({ cwd: env.cwd, env: vars }, store) ?? "";
  };
  return { ...found, archive };
}
