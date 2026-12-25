// Cut 6 of the reviewer `select`: what Python writes for a pick (`receipts.record`,
// `record_floor`). Every refusal and every doubt defers before a write.
import { resolve } from "node:path";
import process from "node:process";

import { localStamp } from "../commands/ledger/clock.ts";
import { identityOf, repoNamer, requireRoot } from "./record-identity.ts";
import { boundAction, floorRow, receiptRow } from "./record-rows.ts";
import type { RecordedCall, RecordedPick } from "./record-rows.ts";
import { ledgerOf, requireNoPendingGate, runInputs } from "./record-state.ts";
import { append } from "./record-write.ts";
import type { SelectHost } from "./select-host.ts";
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
  if (pick.followup !== undefined) deferNow("a follow-up would be written");
  if (call.ref.trim() === "") deferNow("a blank ref");
  const { runId, rubric } = runInputs(call, host);
  const where = { cwd: resolve(env.cwd, call.repoDir ?? ""), env: env.env };
  if ((call.repoDir ?? "") !== "") requireRoot(where);
  const named = repoNamer(host.assets, where);
  const repo = named(call.repo ?? "");
  if (env.env.TZ !== process.env.TZ) deferNow("the time zone needs Python");
  const identity = identityOf(call.ref, repo, host.assets, { ...env, cwd: where.cwd });
  const now = localStamp(new Date(host.now.ms));
  const stamp = { now, repo, identity, shadowed: pick.shadowed === true };
  const ledger = ledgerOf(host);
  const ungated = () => requireNoPendingGate(ledger, call.ref, () => named(""));
  ungated();
  const row =
    runId === undefined
      ? floorRow(call, stamp)
      : receiptRow(call, pick, stamp, { run: runId, rubric });
  const assetsPath = resolve(env.cwd, env.assetsPath);
  const { assets, mark, roots, inputs, inputsUnchanged } = host;
  const runIds = [...(c?.observedRuns ?? []), ...(runId === undefined ? [] : [runId])];
  const invalidates = selectInvalidates({
    ...c,
    repo,
    rawRepo: call.repo,
    ref: call.ref,
    assets,
    runIds,
  });
  const target = {
    ledger,
    assetsPath,
    assets,
    env: env.env,
    mark,
    roots,
    inputs,
    inputsUnchanged,
    ungated,
    invalidates,
    hooks: env.selectHooks,
    attempt: c?.attempt,
  };
  if (!append(target, row, runId))
    return { action: "restore ledger access and rerun select", failed: true };
  return { action: runId === undefined ? pick.action : boundAction(pick.action, runId) };
}

/** `receipts.record` with a run ID, else `record_floor`. */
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
