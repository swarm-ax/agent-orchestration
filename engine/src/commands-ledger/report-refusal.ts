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

// Shared readers also guard valid settings and records that only the compatibility path reads.
const COMPATIBILITY = new Set([
  "--now needs argparse",
  "alias repo key needs Python",
  "daily thresholds need Python",
  "harness overlays need Python",
  "harness preferences need Python",
  "label truncation needs Python",
  "large receipt TTL needs Python",
  "ledger needs rotation",
  "ledger path needs Python",
  "ledger.layout needs Python",
  "ledger.rotate_bytes needs Python",
  "non-ASCII printable",
  "non-ASCII signal",
  "plans or ledger present",
  "provider validation may warn",
  "receipt TTL needs Python",
  "repository name needs Python",
  "rotated ledger segments",
  "row stamp needs Python",
  "snapshot plan label",
  "snapshot repo needs Python",
  "split or ordered ledger",
  "time zone needs Python",
]);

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
  if (result.status !== "defer" && refusal === undefined) return result;
  const blocked = writeGuard([command, ...argv]);
  if (blocked !== undefined && blocked !== before) return handled(1, [], blocked);
  if (result.status === "defer") {
    const keyed =
      result.reason === "flag needs argparse" &&
      argv.some((arg) => arg === "--idempotency-key" || arg.startsWith("--idempotency-key="));
    const unicodeArg =
      (result.reason === "flag value needs argparse" || result.reason === "non-ASCII argument") &&
      argv.some((arg) => Array.from(arg).some((char) => char.charCodeAt(0) > 0x9f));
    if (featureGap || keyed || unicodeArg || COMPATIBILITY.has(result.reason)) return result;
  }
  const message = refusal?.message ?? (result.status === "defer" ? result.reason : command);
  const reason = message
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replace("needs Python", "is unsupported");
  return guarded(() => refuse(refusal?.action ?? ACTIONS[command], `error: ${reason}`));
}
