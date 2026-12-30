// Argparse choices and receipt-context comparison for `--role`, `--complexity`, and `--risk`,
// matching `orch_cli_options.py` and `_dispatch_expected` in `orch_dispatch_check.py`.
import { isAscii, isPrintable } from "./pycompat.ts";
import { deferNow, flagValue, type readArgs } from "./result.ts";

type Args = ReturnType<typeof readArgs>;

const fields = ["role", "complexity", "risk"] as const;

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
