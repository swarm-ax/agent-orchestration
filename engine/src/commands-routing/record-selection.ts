// Cut 6 of the reviewer `select`: what Python writes for a pick (`receipts.record`,
// `record_floor`). Every refusal and every doubt defers before a write.
import { resolve } from "node:path";
import process from "node:process";

import { localStamp } from "../commands/ledger/clock.ts";
import { lockGatesIndex, planGate } from "./plan-gate.ts";
import { identityOf, repoNamer, requireRoot } from "./record-identity.ts";
import { boundAction, floorRow, receiptRow, reservationRow } from "./record-rows.ts";
import type { RecordedCall, RecordedPick } from "./record-rows.ts";
import { ledgerOf, requireNoPendingGate, runInputs, type SelectHost } from "./record-state.ts";
import { append } from "./record-write.ts";
import { selectInvalidates, type SelectTailContext } from "./select-tail.ts";
import { deferNow, isConflict, type RoutingEnv } from "./types.ts";

/** `failed`: the ledger write broke off; the action is all Python prints, with exit 1. */
export type Recorded = { action: string; failed?: true };

function write(
  call: RecordedCall,
  host: SelectHost,
  pick: RecordedPick,
  env: RoutingEnv,
  c?: SelectTailContext,
): Recorded {
  if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
  if (pick.followup !== undefined) deferNow("a follow-up would be written");
  if (call.ref.trim() === "") deferNow("a blank ref");
  const { runId, rubric } = runInputs(call, host);
  const where = { cwd: resolve(env.cwd, call.repoDir ?? ""), env: env.env };
  if ((call.repoDir ?? "") !== "") requireRoot(where);
  const named = repoNamer(host.assets, where);
  if (env.env.TZ !== process.env.TZ) deferNow("the time zone needs Python");
  // record_floor only applies to reviewers. An unbound implementer still passes its gate.
  if (call.trackedImplementer && runId === undefined) {
    const pass = planGate(host, call.ref, named(""));
    if (!host.journal.verify()) deferNow("implementer selection inputs changed");
    pass();
    return { action: pick.action };
  }
  const repo = named(call.repo ?? "");
  const identity = identityOf(call.ref, repo, host.assets, { ...env, cwd: where.cwd });
  const now = localStamp(new Date(host.now.ms));
  const stamp = { now, repo, identity, shadowed: pick.shadowed === true };
  const ledger = ledgerOf(host);
  const gatesIndex = requireNoPendingGate(host.journal, ledger, call.ref, () => named(""));
  const row =
    runId === undefined
      ? floorRow(call, stamp)
      : receiptRow(call, pick, stamp, { run: runId, rubric });
  const assetsPath = resolve(env.cwd, env.assetsPath);
  const { assets, journal } = host;
  const runIds = [...(c?.observedRuns ?? []), ...(runId === undefined ? [] : [runId])];
  const invalidates = selectInvalidates({
    ...c,
    repo,
    rawRepo: call.repo,
    ref: call.ref,
    assets,
    runIds,
  });
  const companion = reservationRow(call, stamp, runId);
  const target = {
    companion,
    ledger,
    assetsPath,
    assets,
    env: env.env,
    journal,
    invalidates,
    hooks: env.selectHooks,
    attempt: c?.attempt,
  };
  const action = runId === undefined ? pick.action : boundAction(pick.action, runId, call);
  if (!append(target, row, runId))
    return { action: "restore ledger access and rerun select", failed: true };
  if (gatesIndex !== undefined) lockGatesIndex(gatesIndex);
  return { action };
}

/** `receipts.record` with a run ID, else `record_floor` for reviewers only. */
export function recordSelection(
  call: RecordedCall,
  host: SelectHost,
  pick: RecordedPick,
  env: RoutingEnv,
  context?: SelectTailContext,
): Recorded {
  try {
    return write(call, host, pick, env, context);
  } catch (error) {
    if (isConflict(error)) throw error;
    return deferNow(error instanceof Error ? error.message : "the record needs Python");
  }
}
