// Argparse choices and receipt-context comparison for `--role`, `--complexity`, and `--risk`,
// matching `orch_cli_options.py` and `_dispatch_expected` in `orch_dispatch_check.py`.
import { isAscii, isPrintable } from "./pycompat.ts";
import { deferNow, flagValue, type readArgs } from "./result.ts";

type Args = ReturnType<typeof readArgs>;

export const contextFlags = ["--complexity", "--risk"];
const contextChoices = {
  role: ["implementer", "reviewer", "orchestrator"],
  complexity: ["trivial", "standard", "hard", "frontier"],
  risk: ["low", "medium", "high"],
} as const;

const fields = ["role", "complexity", "risk"] as const;

/** Defer to argparse when `--complexity` or `--risk` is outside its Python choice list. */
export function checkContextChoices(args: Args): void {
  for (const field of ["complexity", "risk"] as const) {
    const value = flagValue(args, `--${field}`);
    if (value !== undefined && !(contextChoices[field] as readonly string[]).includes(value)) {
      deferNow("argparse choice");
    }
  }
}

function safeRepr(value: unknown): string {
  if (
    typeof value !== "string" ||
    !isAscii(value) ||
    !isPrintable(value) ||
    value.includes("'") ||
    value.includes("\\")
  ) {
    deferNow("receipt context needs Python");
  }
  return `'${value}'`;
}

/** Compare supplied `--role`/`--complexity`/`--risk` against the receipt, returning Python's exact
 * refusal message on mismatch or `undefined` when every supplied value matches. */
export function contextMismatch(args: Args, row: Record<string, unknown>): string | undefined {
  for (const field of fields) {
    const supplied = flagValue(args, `--${field}`);
    const recorded = row[field];
    if (supplied !== undefined && recorded !== undefined && recorded !== null) {
      if (typeof recorded !== "string") deferNow("receipt context needs Python");
      if (supplied !== recorded) {
        return `match --${field} ${safeRepr(supplied)} to the receipt ${field} ${safeRepr(recorded)} or omit --${field}`;
      }
    }
  }
  return undefined;
}
