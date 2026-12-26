// What a ranking takes from the ledger beside assets.yaml: its model cooldowns and, for the
// implementer, the calibration of the precedence order. Whatever else Python takes from it defers.
import { dirname, resolve } from "node:path";

import { repoAliases } from "../commands/landing/identity.ts";
import type { YamlMap } from "../core/yaml.ts";
import { entriesOf, retention } from "../host/ledger.ts";
import {
  calibrateRanking,
  calibrationSettings,
  capacityOverlay,
  HANDBACK_OUTCOMES,
  rankingFit,
  selectCapabilityAdvisory,
  type Calibrated,
  type Candidate,
  type Row as LedgerRow,
} from "../outcomes/entry.ts";
import * as models from "../reviewer-selection/entry.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

const ROLES = ["reviewer", "orchestrator", "unknown"];
/** `select.measured_cost.min_items`: a rung needs this many finished items to be measured. */
const MEASURED_ITEMS = 5;

/** Whether a `dispatch-check` field names anything. */
const found = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;

export function ledgerRows(env: RoutingEnv): LedgerRow[] {
  try {
    const hold = retention();
    const rows: LedgerRow[] = [];
    for (const [, row, chars] of entriesOf(dirname(resolve(env.cwd, env.assetsPath)))) {
      hold(chars);
      rows.push(row);
    }
    return rows;
  } catch (error) {
    return deferNow(error instanceof Error ? error.message : "state Python cannot read");
  }
}

export const cooled = (
  assets: YamlMap,
  rows: readonly LedgerRow[],
  match: models.Resolve,
  now: models.Now,
): YamlMap => (rows.length === 0 ? assets : capacityOverlay(assets, rows, match, now));

export type Evidence = {
  rows: readonly LedgerRow[];
  assets: YamlMap;
  catalog: models.Catalog;
  resolve: models.Resolve;
  now: number;
  complexity: string;
  risk: string;
};

/** The implementer order after `rank_candidates` read the ledger, and the lines it adds. */
export function calibrated<T extends Candidate>(
  ranked: readonly T[],
  evidence: Evidence,
  measured?: readonly T[],
): Calibrated<T> {
  const { rows, assets, catalog } = evidence;
  const implemented = rows.filter(
    (row) =>
      row.event === "complete" && (typeof row.role !== "string" || !ROLES.includes(row.role)),
  );
  if (!measured && implemented.some((row) => HANDBACK_OUTCOMES.includes(row.outcome)))
    deferNow("early handbacks may demote a rung");
  // Such a check can quarantine a provider, which Python says in an advisory.
  if (
    !measured &&
    rows.some(
      (row) => row.event === "dispatch-check" && (found(row.mismatches) || found(row.missing)),
    )
  )
    deferNow("a quarantined capability needs Python");
  const settings = calibrationSettings(assets);
  const canonical = (raw: string | null): string | null => {
    if (raw === null) return null;
    const id = evidence.resolve(raw, true, true)[0]?.get("id");
    return typeof id === "string" ? id : models.norm(raw) || null;
  };
  const fit = rankingFit(rows, catalog, settings, {
    aliases: repoAliases(assets),
    canonical,
    now: evidence.now * 1000,
    continuationHours: 24,
  });
  const { complexity, risk } = evidence;
  const context = { complexity, risk, settings, pacingMargin: settings.margin };
  const result = calibrateRanking(ranked, fit, context, false, measured);
  // Python orders by measured cost wherever calibration does not set the order.
  if (!measured && !result.applied && implemented.length >= MEASURED_ITEMS)
    deferNow("measured cost needs Python");
  return result;
}

export function capabilityLine(
  evidence: Evidence,
  env: RoutingEnv,
  providers: string[],
  winnerProvider: string,
  discoveryHarness: string | undefined,
): string | undefined {
  const explicit = (env.env.AGENT_ORCHESTRATION_HARNESS ?? "").trim();
  const harness =
    explicit ||
    (discoveryHarness ?? "") ||
    ((env.env.T3CODE_THREAD_ID ?? "").trim() !== ""
      ? "t3"
      : (env.env.CODEX_THREAD_ID ?? "").trim() !== ""
        ? "codex"
        : "");
  return selectCapabilityAdvisory(evidence.rows, {
    harness,
    providers,
    winnerProvider,
    asOf: { ms: evidence.now },
  });
}
