// The explicit implementer item form. Use the same holds, run binding and locked
// write as a reviewer, with implementer ranking and receipt details.
import { dueFollowups } from "../outcomes/entry.ts";
import { pausedFollowups } from "./followup-pauses.ts";
import { calibrated, capabilityLine, type Evidence } from "./history.ts";
import { dispatchRef, noteLines, pickable } from "./rank.ts";
import { previewNotes } from "./reviewer-preview.ts";
import {
  implementerOffers,
  orderOffers,
  REASONS,
  rungOf,
  spareAdvisory,
  type RankCall,
  type Pick,
  type Scanned,
} from "./reviewer-rank.ts";
import { requireImplementerDefaults } from "./reviewer-view.ts";
import type { SelectHost } from "./select-host.ts";
import { breakdown, checkHandbacks, measuredOrder } from "./tracked-cost.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

function ranked(scan: Scanned, evidence: Evidence, env: RoutingEnv, capabilities: boolean) {
  checkHandbacks(evidence);
  orderOffers(evidence.catalog, scan.rows);
  const { order, measured } = measuredOrder(scan.rows, evidence);
  const result = calibrated(scan.rows, evidence, order);
  const row = pickable({ ...scan, rows: [...result.rows] });
  const advisory = capabilityLine(
    evidence,
    env,
    order.map((x) => x.provider),
    row.provider,
    capabilities,
  );
  const notes = [...result.lines];
  if (advisory !== undefined) notes.push(advisory);
  notes.push(...spareAdvisory(scan), ...noteLines(scan.notes));
  if (result.applied) measured.clear();
  return { row, rows: result.rows, measured, notes };
}

function offers(call: RankCall, host: SelectHost) {
  const { catalog, resolve, now } = host;
  requireImplementerDefaults(host.assets);
  const rankedOffers = implementerOffers(call, host);
  const { assets, shared } = rankedOffers;
  if (call.available.some((pair) => shared(pair) !== pair))
    deferNow("a harness alias needs resolution");
  const evidence = {
    assets,
    catalog,
    resolve,
    now: now.ms,
    rows: host.rows,
    complexity: call.complexity,
    risk: call.risk,
  };
  return { rankedOffers, evidence };
}

type TrackedPick = Omit<Pick, "stage" | "pair" | "catalogId" | "effort" | "followup"> & {
  stage: undefined;
  followup: undefined;
};

export function rankTracked(
  call: RankCall & { inputs: { capabilities?: boolean } },
  host: SelectHost,
  env: RoutingEnv,
): TrackedPick {
  const { rankedOffers, evidence } = offers(call, host);
  const { scan, grants, poolId, hasCooldown } = rankedOffers;
  const { row, rows, measured, notes } = ranked(
    scan,
    evidence,
    env,
    call.inputs.capabilities === true,
  );
  previewNotes(rankedOffers, row, call, host.catalog);
  const due = dueFollowups(
    host.catalog,
    evidence.assets,
    call.available,
    host.now,
    (model, provider) => {
      for (const line of grants.skipped(model.get("id") as string)) scan.granted.add(line);
      return grants.access(model, provider, poolId);
    },
    poolId,
  );
  const held = pausedFollowups(host.plansDir, due.entries, host.journal);
  if (scan.granted.size > 10) deferNow("a capped note list");
  notes.push(...due.lines(held), ...scan.granted);
  const scoreBreakdown = breakdown(rows, measured, host.plansDir);
  const quotaReasonMask = new Map<string, number>();
  for (const reason of REASONS) quotaReasonMask.set(reason, scan.excluded.get(reason)?.size ?? 0);
  return {
    stage: undefined,
    poolId: row.provider,
    rung: rungOf(row),
    serviceTier: "default",
    candidates: [...scoreBreakdown.keys()],
    scoreBreakdown,
    provisional: false,
    quotaReasonMask,
    notes,
    hasCooldown,
    followup: undefined,
    action: "dispatch " + dispatchRef(row) + " now; choose the reviewer when its step starts",
  };
}
