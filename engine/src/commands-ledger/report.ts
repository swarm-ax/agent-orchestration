import { parseFlags, type Spec } from "./argv.ts";
import { deferNow, guarded, type LedgerCommandResult } from "./types.ts";

const REPORT: Spec = {
  command: "report",
  valued: { "--event": null, "--kind": ["update", "ack", "resource-release", "no-reply"] },
  switches: [],
  required: ["--event", "--kind"],
};

/** `orch.py report`: the missing-flag usage error only; recording a report writes the ledger. */
export function runReport(argv: readonly string[]): LedgerCommandResult {
  return guarded(() => {
    parseFlags(REPORT, argv);
    return deferNow("a report appends to the ledger and resolves the checkout");
  });
}
