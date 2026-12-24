// What a reviewer `select` reads before it records a pick: the run ID and rubric of the call
// (`selection_inputs`) and whether the pick would resolve a pending gate.
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { pyJsonLoads, type PyObject } from "../commands/landing/forge/py-json.ts";
import { gateLabel, gateRepoLabel, validEntry } from "../commands/ledger/gate-rows.ts";
import { reviewEntries } from "../commands/review/ledger-read.ts";
import { runKey, sameRun } from "../commands/review/resolutions.ts";
import { type RecordedCall, rubricOf } from "./record-rows.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

const SELECTION_EVENTS = ["select", "select-receipt", "dispatch-check"];

export const ledgerOf = (host: SelectHost): string => join(dirname(host.plansDir), "ledger.jsonl");

/** Whether a selection row already holds the run ID. */
export function used(ledger: string, run: string): boolean {
  for (const [, row] of reviewEntries(ledger, { events: SELECTION_EVENTS, strict: true }))
    if (SELECTION_EVENTS.includes(row.get("event") as string) && sameRun(row.get("run_id"), run))
      return true;
  return false;
}

/** `selection_inputs`: the run ID and rubric. Python words every refusal. */
export function runInputs(
  call: RecordedCall,
  host: SelectHost,
): { runId: string | undefined; rubric: PyObject | null } {
  try {
    const runId = call.runId === "auto" ? randomUUID().replaceAll("-", "") : call.runId;
    if (runId !== undefined && (runKey(runId) === undefined || used(ledgerOf(host), runId)))
      return deferNow("the run ID is refused");
    return { runId, rubric: call.rubric === undefined ? null : rubricOf(call.rubric) };
  } catch (error) {
    return deferNow(error instanceof Error ? error.message : "the run ID needs Python");
  }
}

/** Python's `gate.passed()` after a pick writes only when the index holds this gate. */
export function requireNoPendingGate(ledger: string, ref: string, repo: () => string): void {
  const index = `${realpathSync.native(ledger)}.gates.json`;
  if (statSync(index, { throwIfNoEntry: false }) === undefined) return;
  const loaded = pyJsonLoads(readFileSync(index, "utf8"));
  if (!(loaded instanceof Map)) deferNow("the gate index needs Python");
  const entries = [...(loaded as PyObject)];
  if (!entries.every(([key, entry]) => validEntry(key, entry)))
    deferNow("the gate index holds an invalid entry");
  if (entries.length === 0) return;
  const key = `select:${gateRepoLabel(repo())}/${gateLabel(ref)}`;
  if (entries.some(([held]) => held === key)) deferNow("a pending select gate would resolve");
}
