// Cut 6 of the reviewer `select`: what Python writes for a pick (`receipts.record`,
// `record_floor`). Every refusal and every doubt defers before a write.
import { resolve } from "node:path";
import process from "node:process";

import { localStamp } from "../commands/ledger/clock.ts";
import { parseGateStamp } from "./defer-gate-ports.ts";
import { GATE_RECORD_WARNING, planGate } from "./plan-gate.ts";
export { GATE_RECORD_WARNING, runInputs, runUsed };
import { identityOf, repoNamer, requireRoot } from "./record-identity.ts";
import { recordLocked } from "./record-locked.ts";
import { boundAction, floorRow, receiptRow, reservationRow, shadowMarks } from "./record-rows.ts";
import type { RecordedCall, RecordedPick } from "./record-rows.ts";
import {
  ledgerOf,
  requireNoPendingGate,
  runInputs,
  runUsed,
  type SelectHost,
} from "./record-state.ts";
import {
  append,
  finishLedgerFailure,
  ledgerAccessFailed,
  RESTORE_LEDGER,
  SelectLedgerAccessFailure,
  verifyUnderReviewsLock,
  writableLedger,
} from "./record-write.ts";
import { selectInvalidates, type SelectTailContext } from "./select-tail.ts";
import { conflictDefer, deferNow, lockBudget, mustSurface, type RoutingEnv } from "./types.ts";

/** `failed`: the ledger write broke off; the action is all Python prints, with exit 1. */
export type Recorded = {
  action: string;
  failed?: true;
  gateWarning?: true;
  gateNotes?: readonly string[];
};

const recordedOutcome = (action: string, gateWarning: boolean): Recorded =>
  gateWarning ? { action, gateWarning: true } : { action };

/** The `ts` of the rows, in the offset of an explicit `--now`. */
const stampText = (host: SelectHost, env: RoutingEnv): string =>
  env.clock?.stamp ?? localStamp(new Date(host.now.ms));

function write(
  call: RecordedCall,
  host: SelectHost,
  pick: RecordedPick,
  env: RoutingEnv,
  c?: SelectTailContext,
  digest?: () => string,
): Recorded {
  if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
  if (pick.followup !== undefined) deferNow("a follow-up would be written");
  if (call.ref.trim() === "") deferNow("a blank ref");
  const { runId, rubric } = runInputs(call, host);
  const where = { cwd: resolve(env.cwd, call.repoDir ?? ""), env: env.env };
  if ((call.repoDir ?? "") !== "") requireRoot(where);
  const named = repoNamer(host.assets, where);
  if (env.env.TZ !== process.env.TZ) deferNow("the time zone needs Python");
  const ledger = ledgerOf(host);
  const locks = lockBudget(env);
  const repo = named(call.repo ?? "");
  const invalidates = selectInvalidates({
    ...c,
    repo,
    rawRepo: call.repo,
    ref: call.ref,
    assets: host.assets,
    runIds: observed(c, runId),
  });
  // record_floor only applies to reviewers. Other roles still pass their gate.
  if ((call.trackedImplementer || call.orchestrator) && runId === undefined) {
    const pass = planGate(
      host,
      call.ref,
      named(""),
      locks,
      call.orchestrator ? invalidates : undefined,
    );
    if (!call.orchestrator && !host.journal.verify({ invalidates }))
      conflictDefer("implementer selection inputs changed");
    return recordedOutcome(pick.action, pass());
  }
  const identity = identityOf(call.ref, repo, host.assets, { ...env, cwd: where.cwd });
  const stamp = {
    now: stampText(host, env),
    repo,
    identity,
    shadowed: pick.shadowed === true,
    aliased: pick.aliased === true,
    capMarks: pick.capMarks,
    scopeShadowed: call.range?.scopeShadowed === true,
  };
  const real = writableLedger(ledger);
  const locked = env.lockedInputs;
  // Under the lock a gate left pending resolves after the receipt instead.
  const gatesIndex =
    locked?.held === true
      ? undefined
      : requireNoPendingGate(host.journal, ledger, call.ref, () => named(""), real + ".gates.json");
  const row =
    runId === undefined
      ? floorRow(call, stamp)
      : receiptRow(call, pick, stamp, { run: runId, rubric });
  const assetsPath = resolve(env.cwd, env.assetsPath);
  const { assets, journal } = host;
  const companion = reservationRow(call, stamp, runId);
  const target = {
    companion,
    ledger,
    gatesIndex,
    assetsPath,
    assets,
    env: env.env,
    journal,
    locks,
    invalidates,
    hooks: env.selectHooks,
    attempt: c?.attempt,
  };
  const action = runId === undefined ? pick.action : boundAction(pick.action, runId, call);
  if (locked !== undefined && runId !== undefined && digest !== undefined) {
    const now = parseGateStamp(stamp.now);
    const gate = { label: call.ref, repo: () => named(""), now: () => now };
    const marks = shadowMarks(stamp);
    const receipt = { locked, row, run: runId, gate, digest, marks, cwd: env.cwd };
    const { refused, notes } = recordLocked(target, receipt);
    if (refused !== undefined) return { action: refused, failed: true };
    return { action, gateNotes: notes };
  }
  const written = append(target, row, runId);
  if (!written.ok) return { action: RESTORE_LEDGER, failed: true };
  return recordedOutcome(action, written.gateWarning);
}

function observed(context: SelectTailContext | undefined, run: string | undefined): string[] {
  const runs = [...(context?.observedRuns ?? [])];
  if (run !== undefined) runs.push(run);
  return runs;
}

/** Python acquires `.reviews.lock.sqlite` before `_selection_hold` whenever `--ref` and `--run-id` are set. */
export function lockCapHold(host: SelectHost, env: RoutingEnv): void {
  const locked = env.lockedInputs;
  if (locked?.held === true) return;
  try {
    const { journal } = host;
    const current = () => journal.verifySnapshot() || locked?.again() !== undefined;
    verifyUnderReviewsLock(ledgerOf(host), journal, lockBudget(env), current);
  } catch (error) {
    if (mustSurface(error)) throw error;
    if (ledgerAccessFailed(error)) finishLedgerFailure();
    deferNow("the holds need Python");
  }
}

/** `receipts.record` with a run ID, else `record_floor` for reviewers only. */
export function recordSelection(
  call: RecordedCall,
  host: SelectHost,
  pick: RecordedPick,
  env: RoutingEnv,
  context?: SelectTailContext,
  digest?: () => string,
): Recorded {
  try {
    return write(call, host, pick, env, context, digest);
  } catch (error) {
    if (mustSurface(error)) throw error;
    if (error instanceof SelectLedgerAccessFailure) return { action: RESTORE_LEDGER, failed: true };
    return deferNow(error instanceof Error ? error.message : "the record needs Python");
  }
}
