import { decodedRun, isRunId, type Accepted } from "./receipt-lookup.ts";
import { deferNow } from "./result.ts";
import type { FileObservation } from "./verdict-settings.ts";
import type { BoundGuard } from "./verdict-state.ts";

function uniqueSpelling(hint: string, run: string, { view }: Accepted): boolean {
  if (decodedRun(run) !== hint) return false;
  if (view.incompleteRunHistory === true) deferNow("archived turn aliases need Python");
  for (const { row } of view.entries) {
    if (row.event === "runtime-evidence") continue;
    const value = Object.hasOwn(row, "worker_run") ? row.worker_run : row.run_id;
    if (typeof value !== "string" || value === run || !isRunId(value) || decodedRun(value) !== hint)
      continue;
    if (row.exact_run !== undefined && typeof row.exact_run !== "boolean")
      deferNow("ambiguous exact run marker");
    if (row.exact_run === true || value.includes("%")) return false;
  }
  return true;
}

export function observedIdentity(
  file: FileObservation | undefined,
  run: string,
  bound: BoundGuard | undefined,
  accepted: Accepted,
): { refusal?: string; adopted?: string } {
  if (file === undefined) return {};
  const message = "use an observation for the recorded worker and run";
  if (bound?.worker !== undefined && file.worker !== undefined && file.worker !== bound.worker)
    return { refusal: message };
  const hint = file.supplied ?? bound?.workerRun;
  if (file.run !== undefined && hint !== undefined && hint !== run) {
    if (!uniqueSpelling(hint, run, accepted))
      return { refusal: `${message} or pass --worker-run=${run}` };
  }
  if (bound !== undefined && bound.workerRun !== run) {
    if (!bound.legacy || !uniqueSpelling(bound.workerRun, run, accepted))
      return { refusal: `${message} with --worker-run=${bound.workerRun}` };
    return { adopted: bound.workerRun };
  }
  return hint !== undefined && hint !== run ? { adopted: run } : {};
}
