// Cut 6 of the reviewer `select`: what Python writes for a pick (`receipts.record`,
// `record_floor`). Every refusal and every doubt defers before a write.
import { resolve } from "node:path";
import process from "node:process";

import { GATE_RECORD_WARNING, planGate } from "./plan-gate.ts";
export { lockedInputs, requireLockedInputs, runInputs, scoreRow, type Recorded };
import { identityOf, repoNamer, requireRoot, stampText } from "./record-identity.ts";
import { lockedInputs, recordLocked, type Recorded } from "./record-locked.ts";
import {
  boundAction,
  floorRow,
  receiptRow,
  reservationRow,
  scoreRow,
  shadowMarks,
} from "./record-rows.ts";
import type { RecordedCall, RecordedPick } from "./record-rows.ts";
import {
  ledgerOf,
  requireNoPendingGate,
  requireLockedInputs,
  runInputs,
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

const recordedOutcome = (action: string, gateWarning: boolean): Recorded => ({
  action,
  gateNotes: gateWarning ? [GATE_RECORD_WARNING] : [],
});

// A range cannot look up the checkout again while passing a gate under the lock.
function gateRepository(files: RoutingEnv["queryFiles"], named: (name: string) => string) {
  if (files?.ranged !== true) return () => named("");
  const repo = named("");
  return () => repo;
}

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
    now: stampText(host.now.ms, env),
    repo,
    identity,
    shadowed: pick.shadowed === true,
    aliased: pick.aliased === true,
    capMarks: pick.capMarks,
    scopeShadowed: call.range?.scopeShadowed === true,
  };
  const real = writableLedger(ledger);
  const { cwd, queryFiles } = env;
  const gateRepo = gateRepository(queryFiles, named);
  const gatesIndex = requireNoPendingGate(
    host.journal,
    ledger,
    call.ref,
    gateRepo,
    real + ".gates.json",
    queryFiles,
  );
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
  const action =
    runId === undefined ? pick.action : boundAction(pick.action, runId, call, env.ledgerPath);
  const gate = { label: call.ref, repo: gateRepo, stamp: stamp.now };
  const receipt = { row, action, gate, digest: c?.digest, marks: shadowMarks(stamp), cwd };
  return writeRow(target, receipt, runId, queryFiles);
}

function writeRow(
  target: Parameters<typeof recordLocked>[0],
  receipt: Omit<Parameters<typeof recordLocked>[1], "run" | "locked">,
  run: string | undefined,
  files: RoutingEnv["queryFiles"],
): Recorded {
  const locked = files?.locked;
  if (locked !== undefined && run !== undefined)
    return recordLocked(target, { ...receipt, run, locked, ranged: files?.ranged });
  const { ok, gateWarning } = append(target, receipt.row, run);
  if (!ok) return { action: RESTORE_LEDGER, failed: true };
  return recordedOutcome(receipt.action, gateWarning);
}

function observed(context: SelectTailContext | undefined, run: string | undefined): string[] {
  const runs = [...(context?.observedRuns ?? [])];
  if (run !== undefined) runs.push(run);
  return runs;
}

/** Python acquires `.reviews.lock.sqlite` before `_selection_hold` whenever `--ref` and `--run-id` are set. */
export function lockCapHold(host: SelectHost, env: RoutingEnv): void {
  const locked = env.queryFiles?.locked;
  if (locked?.held === true) return;
  try {
    verifyUnderReviewsLock(ledgerOf(host), host.journal, lockBudget(env), locked?.again);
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
): Recorded {
  try {
    return write(call, host, pick, env, context);
  } catch (error) {
    if (mustSurface(error)) throw error;
    if (error instanceof SelectLedgerAccessFailure) return { action: RESTORE_LEDGER, failed: true };
    return deferNow(error instanceof Error ? error.message : "the record needs Python");
  }
}
