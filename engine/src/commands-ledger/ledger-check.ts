import { parseFlags, type Spec } from "./argv.ts";
import { requireEmptySandbox } from "./sandbox.ts";
import { guarded, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const LEDGER_CHECK: Spec = { command: "ledger-check", valued: {}, switches: [], required: [] };

/**
 * `orch.py ledger-check` without flags in a sandbox without assets, plans or ledger. Repair,
 * migration, repository scoping and every audit of real rows defer.
 */
export function runLedgerCheck(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    parseFlags(LEDGER_CHECK, argv);
    requireEmptySandbox(env);
    return handled(0, ["ok: no ledger gaps found"]);
  });
}
