import type { LockMeter, ReviewsLockBudget } from "../commands/review/reviews-lock.ts";
import { Deferral as CommandDeferral, deferralReason } from "../commands/shared/result.ts";

/** Optional instrumentation hooks for tests (no CLI flags or user-facing behavior). */
export type DispatchHooks = {
  beforeGateLock?: () => void;
  beforeLock?: (attempt: number) => void;
  insideLock?: (attempt: number) => void;
  onReload?: (attempt: number, serialized: boolean) => void;
  onLedgerRead?: (insideLock: boolean) => void;
};

/** Inputs the caller resolves once; nothing here reads the process environment. */
export { Defer } from "../commands/review/report-text.ts";
export type DispatchEnv = {
  /** Callers collecting lockWaitMs can supply the command's budget. */
  lockBudget?: ReviewsLockBudget | undefined;
  cwd: string;
  /** assets.yaml (`$AGENT_ORCHESTRATION_ASSETS` or the per-user default). */
  assetsPath: string;
  /** `--assets` as typed, which printed retry commands repeat. */
  assetsFlag?: string | undefined;
  /** `launch --plans-dir`, the board root in place of `plans/` next to assets. */
  plansDir?: string | undefined;
  /** `launch --no-probe`: Python then never opens the probe's assets lock. */
  skipProbe?: boolean | undefined;
  /** Git top level of `cwd`, or `cwd` itself outside a repository. */
  repoRoot: string;
  /** The caller's variables; without them a verdict, which records, defers. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
  lockMeter?: LockMeter | undefined;
};

/** `defer` means: run the Python oracle (fail closed, never a guess). */
export type DispatchResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

class Deferral extends CommandDeferral {}

export const isDeferral = (error: unknown): error is CommandDeferral =>
  error instanceof CommandDeferral;

export function deferNow(reason: string): never {
  throw new Deferral(reason);
}

/** Defers with the reason of a deferral thrown here or by a shared module, else `fallback`. */
export function deferKeepingReason(error: unknown, fallback: string): never {
  if (error instanceof Deferral) throw error;
  return deferNow(deferralReason(error) ?? fallback);
}

export function guarded(run: () => DispatchResult): DispatchResult {
  try {
    return run();
  } catch (error) {
    if (isDeferral(error)) return { status: "defer", reason: error.message };
    throw error;
  }
}

export const handled = (
  exitCode: number,
  stdout: readonly string[],
  stderr: readonly string[] = [],
): DispatchResult => ({
  status: "handled",
  exitCode,
  stdout: stdout.map((line) => line + "\n").join(""),
  stderr: stderr.map((line) => line + "\n").join(""),
});

export const action = (text: string): string => "action: " + text;

type Parsed = { flags: Map<string, string | true>; positionals: string[] };

/**
 * Strict reader for `--flag value`, `--flag=value` and switches. Anything argparse could treat
 * differently defers: unknown or abbreviated flags, repeats, `--`, values or positionals with a
 * leading `-` (but `--observed -`, standard input), and a missing value.
 */
export function readArgs(
  argv: readonly string[],
  valued: readonly string[],
  switches: readonly string[],
): Parsed {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (!token.startsWith("-")) {
      positionals.push(token);
      continue;
    }
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (flags.has(name)) deferNow("repeated flag");
    if (switches.includes(name) && cut < 0) {
      flags.set(name, true);
    } else if (valued.includes(name)) {
      const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
      const stdin = value === "-" && name === "--observed";
      if (value === undefined || (value.startsWith("-") && !stdin)) deferNow("flag value");
      flags.set(name, value);
    } else deferNow("flag needs argparse");
  }
  return { flags, positionals };
}

/** The value of a valued flag, if it was passed. */
export const flagValue = (parsed: Parsed, name: string): string | undefined => {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
};
export { transfersSet, withoutPython } from "../commands/shared/standalone.ts";
