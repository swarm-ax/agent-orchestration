import { guarded, handled } from "../commands/shared/result.ts";
import { writeGuard } from "../slice-router/wrote.ts";
import { refuse, type LedgerCommandResult } from "./types.ts";

export { deferNow as defer, finish } from "../commands/shared/result.ts";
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

// Only these shared diagnostics establish a native rejection in the four ledger commands.
const REFUSALS = new Set([
  "Python names an unsafe lock sidecar",
  "assets directory unreadable",
  "file is a ledger database",
  "invalid choice",
  "ledger lock is damaged or busy",
  "ledger lock is unusable or busy",
  "ledger lock needs Python",
  "ledger path is not a plain file",
  "ledger path is not a regular file",
  "ledger path is not writable",
  "ledger row needs Python",
  "ledger segment is not a plain file",
  "ledger unreadable",
  "lock is not a regular file",
  "lock is unusable or busy",
  "lone surrogate",
  "non-UTF-8 snapshot name",
  "snapshot encoding",
  "snapshot owner_thread",
  "the ledger is not UTF-8",
]);

class LedgerInputError extends Error {
  readonly action: string | undefined;

  constructor(message: string, action?: string) {
    super(message);
    this.action = action;
  }
}

export function rejectInput(message: string, action?: string): never {
  throw new LedgerInputError(message, action);
}

export function answerLedger(
  command: keyof typeof ACTIONS,
  argv: readonly string[],
  run: () => LedgerCommandResult,
): LedgerCommandResult {
  const invocation = [command, ...argv];
  const before = writeGuard(invocation);
  const caught: { refusal?: LedgerInputError } = {};
  const result = guarded(() => {
    try {
      return run();
    } catch (error) {
      if (error instanceof LedgerInputError) {
        caught.refusal = error;
        return handled(1, []);
      }
      throw error;
    }
  });
  const { refusal } = caught;
  if (result.status !== "defer" && refusal === undefined) return result;
  const blocked = writeGuard(invocation);
  if (blocked !== undefined && blocked !== before) return handled(1, [], blocked);
  if (result.status === "defer" && !REFUSALS.has(result.reason)) return result;
  const message = refusal?.message ?? (result.status === "defer" ? result.reason : command);
  const reason = message
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replace("needs Python", "is unsupported");
  return guarded(() => refuse(refusal?.action ?? ACTIONS[command], `error: ${reason}`));
}
