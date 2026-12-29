import type { Accepted } from "./receipt-lookup.ts";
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
