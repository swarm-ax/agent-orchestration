// What a reviewer `select` reads before it records a pick: the run ID and rubric of the call
// (`selection_inputs`) and whether the pick would resolve a pending gate.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";

import { watchGatesSemantic, type ReadJournal } from "../commands-dispatch/host-watch.ts";
import type { PyObject } from "../commands/landing/forge/py-json.ts";
import { gateLabel, gateRepoLabel, validEntry } from "../commands/ledger/gate-rows.ts";
import { runKey, sameRun } from "../commands/review/resolutions.ts";
import { type RecordedCall, rubricOf } from "./record-rows.ts";
import type { SelectHost } from "./select-host.ts";
export type { SelectHost };
import { ID_IN_USE, RESTORE_LEDGER } from "./select-lock-preflight.ts";
import { action, deferNow, finish, handled, type RoutingEnv } from "./types.ts";

const SELECTION_EVENTS = ["select", "select-receipt", "dispatch-check"];

export const ledgerOf = (host: SelectHost): string => host.ledger;

/** Whether a selection row already holds the run ID. */
function used(rows: SelectHost["rows"], run: string): boolean {
  return rows.some(
    (row) => SELECTION_EVENTS.includes(row["event"] as string) && sameRun(row["run_id"], run),
  );
}

/** Once the lock is held, a used run ID and then a catalog that cannot be opened end the call. */
export function requireLockedInputs(
  { runId }: RecordedCall,
  { rows, catalogLost }: SelectHost,
  env: RoutingEnv,
  lines: readonly string[],
): void {
  if (env.queryFiles?.locked?.held !== true) return;
  const stop = (text: string) => finish(handled(1, [...lines, action(text)]));
  if (runId !== undefined && used(rows, runId)) stop(ID_IN_USE);
  if (catalogLost === true) stop(RESTORE_LEDGER);
}

/** `selection_inputs`: the run ID and rubric. Python words every refusal. */
export function runInputs(
  call: RecordedCall,
  host: SelectHost,
  onUsed?: (reason: string) => never,
): { runId: string | undefined; rubric: PyObject | null } {
  const runId = call.runId === "auto" ? randomUUID().replaceAll("-", "") : call.runId;
  if (runId !== undefined) {
    if (runKey(runId) === undefined) return deferNow("the run ID is refused");
    if (used(host.rows, runId)) {
      onUsed?.(ID_IN_USE);
      return deferNow("the run ID is refused");
    }
  }
  try {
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
  index = realpathSync.native(ledger) + ".gates.json",
  files?: RoutingEnv["queryFiles"],
): string | undefined {
  // Under the reviews lock a gate left pending resolves after the receipt instead.
  if (files?.locked?.held === true) return undefined;
  const repoName = repo();
  const loaded = watchGatesSemantic(journal, index, { gate: "select", repo: repoName, ref });
  if (!loaded) return undefined;
  const entries = Array.from(loaded);
  if (!entries.every(([key, value]) => validEntry(key, value)))
    deferNow("the gate index holds an invalid entry");
  if (entries.length === 0) deferNow("empty gate index would be removed");
  if (loaded.has(`select:${gateRepoLabel(repoName)}/${gateLabel(ref)}`))
    deferNow("a pending select gate would resolve");
  return index;
}
