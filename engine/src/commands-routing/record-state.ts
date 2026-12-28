// What a reviewer `select` reads before it records a pick: the run ID and rubric of the call
// (`selection_inputs`) and whether the pick would resolve a pending gate.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { pyJsonLoads, type PyObject } from "../commands/landing/forge/py-json.ts";
import { gateLabel, gateRepoLabel, validEntry } from "../commands/ledger/gate-rows.ts";
import type { ReadJournal } from "../commands/review/entry-e1.ts";
import { runKey, sameRun } from "../commands/review/resolutions.ts";
import { type RecordedCall, rubricOf } from "./record-rows.ts";
import type { SelectHost } from "./select-host.ts";
export type { SelectHost };
import { deferNow } from "./types.ts";

const SELECTION_EVENTS = ["select", "select-receipt", "dispatch-check"];

export const ledgerOf = (host: SelectHost): string => join(dirname(host.plansDir), "ledger.jsonl");

/** Whether a selection row already holds the run ID. */
function used(rows: SelectHost["rows"], run: string): boolean {
  return rows.some(
    (row) => SELECTION_EVENTS.includes(row["event"] as string) && sameRun(row["run_id"], run),
  );
}

/** `selection_inputs`: the run ID and rubric. Python words every refusal. */
export function runInputs(
  call: RecordedCall,
  host: SelectHost,
): { runId: string | undefined; rubric: PyObject | null } {
  try {
    const runId = call.runId === "auto" ? randomUUID().replaceAll("-", "") : call.runId;
    if (runId !== undefined && (runKey(runId) === undefined || used(host.rows, runId)))
      return deferNow("the run ID is refused");
    return { runId, rubric: call.rubric === undefined ? null : rubricOf(call.rubric) };
  } catch (error) {
    return deferNow(error instanceof Error ? error.message : "the run ID needs Python");
  }
}

/** Python's `gate.passed()` after a pick removes an empty index or resolves this gate.
 * Returns the real gates index path when one exists, else `undefined`. */
export function requireNoPendingGate(
  journal: ReadJournal,
  ledger: string,
  ref: string,
  repo: () => string,
): string | undefined {
  const index = realpathSync.native(ledger) + ".gates.json";
  const entry = journal.readFile(index);
  if (entry.kind === "dangling") deferNow("dangling gate index");
  if (entry.kind === "absent") return undefined;
  const loaded = pyJsonLoads(entry.bytes.toString("utf8"));
  if (!(loaded instanceof Map)) deferNow("the gate index needs Python");
  const entries = [...(loaded as PyObject)];
  if (!entries.every(([key, value]) => validEntry(key, value)))
    deferNow("the gate index holds an invalid entry");
  if (entries.length === 0) deferNow("empty gate index would be removed");
  const key = `select:${gateRepoLabel(repo())}/${gateLabel(ref)}`;
  if (entries.some(([held]) => held === key)) deferNow("a pending select gate would resolve");
  return index;
}
