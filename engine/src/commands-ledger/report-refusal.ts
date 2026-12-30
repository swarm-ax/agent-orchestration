import { Deferral, guarded, handled } from "../commands/shared/result.ts";
import { writeGuard } from "../slice-router/wrote.ts";
import { refuse, type LedgerCommandResult } from "./types.ts";

export { finish } from "../commands/shared/result.ts";
export { handled, refuse, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const ACTIONS = {
  digest: "pass a readable terminal report source or ask the child for its orch-receipt block",
  handback:
    "check the report, ref and ledger settings, then rerun handback --help for supported options",
  "ledger-check":
    "check ledger access and settings, then rerun ledger-check --help for supported options",
  report:
    "check the event ID, checkout and ledger access, then rerun report --help for supported options",
};

class LedgerInputError extends Error {
  readonly action: string | undefined;

  constructor(message: string, action?: string) {
    super(message);
    this.action = action;
  }
}

class LedgerFeatureGap extends Deferral {}

export function rejectInput(message: string, action?: string): never {
  throw new LedgerInputError(message, action);
}

/** Compatibility for complete command forms whose semantics are still implemented by Python. */
export function defer(message: string): never {
  throw new LedgerFeatureGap(message);
}

export function answerLedger(
  command: keyof typeof ACTIONS,
  argv: readonly string[],
  run: () => LedgerCommandResult,
): LedgerCommandResult {
  const before = writeGuard([command]);
  const caught: { featureGap: boolean; refusal?: LedgerInputError } = { featureGap: false };
  const result = guarded(() => {
    try {
      return run();
    } catch (error) {
      if (error instanceof LedgerInputError) {
        caught.refusal = error;
        return handled(1, []);
      }
      caught.featureGap = error instanceof LedgerFeatureGap;
      throw error;
    }
  }, "the ledger operation could not be completed");
  const { refusal, featureGap } = caught;
  if (refusal === undefined && (result.status !== "defer" || featureGap)) return result;
  const blocked = writeGuard([command, ...argv]);
  if (blocked !== undefined && blocked !== before) return handled(1, [], blocked);
  const message = refusal?.message ?? (result.status === "defer" ? result.reason : command);
  const reason = message
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replace("needs Python", "is unsupported");
  return guarded(() => refuse(refusal?.action ?? ACTIONS[command], `error: ${reason}`));
}
