// The explicit implementer item form. Use the same holds, run binding and locked
// write as a reviewer, with implementer ranking and receipt details.
import { dueFollowups } from "../outcomes/entry.ts";
import { pausedFollowups } from "./followup-pauses.ts";
import { markHandbacks, calibrated, capabilityLine, type Evidence } from "./history.ts";
import { capNotes, dispatchRef, noteLines, POLICIES, type Row } from "./rank.ts";
import { previewNotes } from "./reviewer-preview.ts";
import {
  implementerOffers,
  paceAdvice,
  bands,
  orderOffers,
  REASONS,
  reserveNotes,
  rungOf,
  spareAdvisory,
  type RankCall,
  type Pick as ReviewPick,
  type Scanned,
} from "./reviewer-rank.ts";
import { requireImplementerDefaults } from "./reviewer-view.ts";
import type { SelectHost } from "./select-host.ts";
import { breakdown, measuredOrder } from "./tracked-cost.ts";
import { deferNow } from "./types.ts";

function ranked(
  scan: Scanned,
  evidence: Evidence,
  harness: string,
  reserved: (row: Row) => string[],
) {
  const notes = markHandbacks(scan.rows, evidence);
  const original = [...scan.rows];
  const sort = (rows: typeof original) => {
    orderOffers(evidence.catalog, rows);
    bands(rows, evidence.assets);
  };
  sort(scan.rows);
  const { order, measured } = measuredOrder(scan.rows, evidence);
  const result = calibrated(scan.rows, evidence, order);
  const row = result.rows[0] ?? deferNow("no offer meets the tier");
  const advisory = capabilityLine(
    evidence,
    order.map((x) => x.provider),
    row.provider,
    harness,
  );
  notes.push(...result.lines);
  if (advisory !== undefined) notes.push(advisory);
  notes.push(
    ...reserved(row),
    ...spareAdvisory(
      scan,
      paceAdvice(original, row, (prior) => {
        sort(prior);
        return calibrated(prior, evidence, measuredOrder(prior, evidence).order).rows[0];
      }),
    ),
    ...noteLines(scan.notes),
  );
  if (result.applied) measured.clear();
  return { row, rows: result.rows, measured, notes };
}

function offers(call: RankCall, host: SelectHost) {
  const { catalog, resolve, now } = host;
  requireImplementerDefaults(host.assets);
  const rankedOffers = implementerOffers(call, host);
  // The shared view resolves quota and calibration pools. Keep the offered
  // provider on the rung and the original ledger spellings for evidence.
  const { assets } = rankedOffers;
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

export type TrackedPick = Omit<
  ReviewPick,
  "stage" | "granted" | "pair" | "catalogId" | "effort" | "followup"
> & {
  stage: undefined;
  followup: undefined;
  reserveBaseline?: boolean;
  overrideMetadata?: { overrideReason: string; preOverridePick?: string };
};

type ImplementerRank = ReturnType<typeof ranked> &
  Pick<ReturnType<typeof implementerOffers>, "poolId" | "scan" | "hasCooldown">;

export function rankImplementer(
  call: RankCall,
  host: SelectHost,
  harness: string,
  caller: "select" | "launch" | "defer",
): ImplementerRank | undefined {
  const { rankedOffers, evidence } = offers(call, host);
  const { scan, grants, poolId, hasCooldown } = rankedOffers;
  if (scan.rows.length === 0) {
    call.onEmpty?.(rankedOffers);
    return undefined;
  }
  const { rt: tier, floor } = rankedOffers;
  const scanned = { offers: rankedOffers, host, available: call.available, tier, floor };
  const { row, rows, measured, notes } = ranked(scan, evidence, harness, (pick) => [
    ...reserveNotes(pick, scan.rows, scanned, caller === "select"),
    // `launch` prints the grants before the offers' notes, and reads no reviewer or follow-up.
    ...(caller === "launch" ? capNotes([...scan.granted]) : []),
  ]);
  if (caller === "launch") return { row, rows, measured, notes, poolId, scan, hasCooldown };
  previewNotes(rankedOffers, row, call, host.catalog);
  const due = dueFollowups(
    host.catalog,
    evidence.assets,
    call.available,
    host.now,
    (model, provider) => {
      for (const line of grants.skipped(model, provider)) scan.granted.add(line);
      return grants.access(model, provider);
    },
    poolId,
  );
  const held = pausedFollowups(host.queryPlansDir ?? host.plansDir, due.entries, host.journal);
  notes.push(...due.lines(held), ...capNotes([...scan.granted]));
  if (row.serviceTier?.advisory !== undefined) notes.push(row.serviceTier.advisory);
  return { row, rows, measured, notes, poolId, scan, hasCooldown };
}

export function rankTracked(call: RankCall, host: SelectHost, harness: string): TrackedPick {
  const { row, rows, measured, notes, poolId, scan, hasCooldown } =
    rankImplementer(call, host, harness, "select") ?? deferNow("no offer meets the tier");
  const scoreBreakdown = breakdown(rows, measured, host.plansDir);
  const quotaReasonMask = new Map<string, number>();
  for (const reason of REASONS) quotaReasonMask.set(reason, scan.excluded.get(reason)?.size ?? 0);
  return {
    stage: undefined,
    ...(call.overrideBaseline === true
      ? { reserveBaseline: row.key[4] === POLICIES.indexOf("preserve") }
      : {}),
    poolId: poolId(row.provider),
    rung: rungOf(row),
    serviceTier: row.serviceTier?.name ?? "default",
    candidates: [...scoreBreakdown.keys()],
    scoreBreakdown,
    provisional: false,
    quotaReasonMask,
    notes: call.overrideBaseline === true ? [...scan.granted] : notes,
    hasCooldown,
    followup: undefined,
    action: "dispatch " + dispatchRef(row) + " now; choose the reviewer when its step starts",
  };
}
