// F13 under the target lock: the merge GitHub reports is saved in the queue receipt, and the gate
// passes. TS only (D5): once the receipt says merged, the PR's lineage is recorded.
import type { LandArgs } from "../command.ts";
import type { ForgeItem } from "../forge-item.ts";
import { hold } from "../stop.ts";
import type { LandingStop } from "../stop.ts";
import { PyValueError } from "./errors.ts";
import { heldOutput } from "./forge-text.ts";
import { clearAttemptMarker, COMMIT_SHA, saveQueuedReceipt } from "./markers.ts";
import { isDict } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import type { StatusPorts } from "./queue-ports.ts";
import { statusCommand } from "./queue-text.ts";
import { closeLineage } from "./receipt-closing.ts";

/** The receipt and the attempt marker the reconcile found unchanged under the lock. */
export type Unchanged = {
  readonly item: ForgeItem;
  readonly saved: PyObject;
  readonly marker: string;
  /** The marker is `pending`, so the merge clears it. */
  readonly pending: boolean;
};

/** The forge's status for the receipt; a merge with its SHA is saved and passes, else null. Its
 * lines wait until no step can defer (#1646 F1). */
export const recordMerged = (
  ports: StatusPorts,
  a: LandArgs,
  found: Unchanged,
): LandingStop | null => heldOutput(ports.out, (out) => merged({ ...ports, out }, a, found));

function merged(ports: StatusPorts, a: LandArgs, found: Unchanged): LandingStop | null {
  const { item, saved, marker, pending } = found;
  const state = new Map(saved).set("base", saved.get("base_tip") ?? null);
  let result: PyJson;
  try {
    result = ports.forge(a, state);
  } catch (error) {
    if (error instanceof PyValueError) return null;
    throw error;
  }
  const sha = isDict(result) && result.get("status") === "merged" ? result.get("sha") : undefined;
  if (typeof sha !== "string" || !COMMIT_SHA.test(sha)) return null;
  const status = statusCommand(a);
  ports.out("status: " + status);
  const { files, out, context } = ports;
  if (!saveQueuedReceipt(files, out, String(a["receipt"]), saved, undefined, sha, context.env))
    return hold(
      "receipt-unwritable",
      `hold landing; merged at ${sha} but receipt update failed; make the landing receipt path writable and run ${status}`,
    );
  closeLineage(ports.closing, item, saved, out);
  if (pending) clearAttemptMarker(files, marker);
  const action = `merged at ${sha}; run the status command above`;
  return { rc: 0, action, recorded: null, lastReason: null, passed: true };
}
