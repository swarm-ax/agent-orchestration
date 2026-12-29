import { cleanRef } from "../projection/clean-ref.ts";
import { isPrintable } from "./pycompat.ts";
import { type Accepted, type BoundSelect, isRunId } from "./receipt-lookup.ts";
import { deferNow } from "./result.ts";
import type { finalRange } from "./verdict-range.ts";

export { shorthandIdentity } from "./shorthand-scope.ts";

export type DispatchRole = "reviewer" | "implementer" | "orchestrator";

export function dispatchRole({ role, exact_shorthand: shorthand }: Accepted["row"]): DispatchRole {
  if (role !== "reviewer" && role !== "implementer" && role !== "orchestrator")
    deferNow("receipt role");
  if (role === "orchestrator" && shorthand !== true) deferNow("receipt role and shorthand");
  return role;
}

export function requireFirstShorthandBind(
  { row, selectCount }: Accepted,
  role: DispatchRole,
  isFinal: boolean,
): void {
  if (row.exact_shorthand !== true) return;
  if (isFinal) deferNow("a final range receipt");
  if (selectCount !== 0)
    deferNow(role === "orchestrator" ? "bound orchestrator receipt" : "bound shorthand receipt");
}

export function requireRange(
  role: DispatchRole,
  row: Accepted["row"],
  range: ReturnType<typeof finalRange>,
): void {
  if (role === "implementer" && (range !== undefined || Boolean(row.base) || Boolean(row.head)))
    deferNow("a final-review implementer verdict");
  if (range === undefined) {
    if (Boolean(row.base) || Boolean(row.head)) deferNow("a final range receipt");
  } else if (row.base !== range.base || row.head !== range.head) {
    deferNow("the receipt names another range");
  }
}

function requireBoundFinalRange(accepted: Accepted, bound: BoundSelect): void {
  const { role, base, head } = accepted.row;
  if (role !== "reviewer" || bound.row.base !== base || bound.row.head !== head)
    deferNow("bound final review");
}

export function boundCandidate(
  accepted: Accepted,
  ref: string,
  isFinal: boolean,
  observed: boolean,
): BoundSelect | undefined {
  if (accepted.selectCount === 0) return undefined;
  if (accepted.selectCount > 1) deferNow("receipt bound");
  const bound = accepted.bound ?? deferNow("receipt bound");
  if (isFinal) requireBoundFinalRange(accepted, bound);
  if (
    bound.row.exact_run !== true &&
    ((!isFinal && !observed) ||
      (bound.row.exact_run !== undefined && bound.row.exact_run !== false))
  )
    deferNow("legacy binding");
  if (typeof bound.row.worker_run !== "string" || !isRunId(bound.row.worker_run))
    deferNow("legacy binding");
  if (bound.row.ref_shadow !== undefined) deferNow("receipt shadow needs Python");
  if (
    bound.row.worker !== undefined &&
    bound.row.worker !== null &&
    (typeof bound.row.worker !== "string" || !isPrintable(bound.row.worker))
  )
    deferNow("bound receipt carries worker");
  if (bound.row.ref !== cleanRef(ref) || bound.row.repo !== accepted.row.repo)
    deferNow("receipt already bound");
  return bound;
}
